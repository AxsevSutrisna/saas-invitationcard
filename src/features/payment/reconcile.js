import "server-only";
import { db } from "@/lib/db";
import { getTransactionStatus } from "@/features/payment/services/midtrans";
import {
  findTransactionByOrderId,
  claimTransactionTransition,
} from "@/features/payment/repository";
import {
  upsertActiveSubscription,
  revokeActiveSubscription,
} from "@/features/subscription/repository";
import { grantEntitlementFromPackage } from "@/features/entitlement/service";
import { revokeEntitlementsByTransactionId } from "@/features/entitlement/repository";
import { createResellerCredit } from "@/features/reseller/repository";
import { sendEmail } from "@/lib/email";

/**
 * Memetakan (transaction_status, fraud_status) Midtrans ke status internal.
 * @returns {"SUCCESS"|"FAILED"|"REFUNDED"|"PENDING"}
 */
function mapMidtransStatus(transactionStatus, fraudStatus) {
  if (
    transactionStatus === "settlement" ||
    (transactionStatus === "capture" && fraudStatus === "accept")
  ) {
    return "SUCCESS";
  }
  if (
    transactionStatus === "refund" ||
    transactionStatus === "partial_refund" ||
    transactionStatus === "chargeback" ||
    transactionStatus === "partial_chargeback"
  ) {
    return "REFUNDED";
  }
  if (
    transactionStatus === "deny" ||
    transactionStatus === "cancel" ||
    transactionStatus === "expire" ||
    transactionStatus === "failure"
  ) {
    return "FAILED";
  }
  return "PENDING"; // pending / capture(challenge) / authorize
}

/**
 * Rekonsiliasi OTORITATIF sebuah transaksi berdasarkan Get Status API Midtrans,
 * lalu jalankan efek samping pemenuhan (langganan / entitlement / kredit reseller)
 * secara "exactly-once" via klaim transisi status atomik.
 *
 * Dipakai BERSAMA oleh:
 *  - Webhook Midtrans (server-to-server, setelah verifikasi signature), dan
 *  - Polling status di halaman pembayaran (penting di dev saat webhook tak
 *    terjangkau dari internet).
 *
 * @param {string} orderId
 * @param {{ transaction?: object }} [opts] - transaksi yang sudah di-fetch (opsional)
 * @returns {Promise<{ ok: boolean, status: string|null, changed: boolean, notFound?: boolean, mismatch?: boolean }>}
 */
export async function reconcilePaymentByOrderId(orderId, { transaction: preTx } = {}) {
  const transaction = preTx || (await findTransactionByOrderId(orderId));
  if (!transaction) return { ok: false, notFound: true, status: null, changed: false };

  // Status terminal (REFUNDED/FAILED) tidak akan berubah lagi → hindari panggilan
  // Get Status API yang sia-sia. (SUCCESS sengaja TIDAK di-skip agar transisi
  // SUCCESS→REFUNDED dari webhook tetap diproses.)
  if (transaction.status === "REFUNDED" || transaction.status === "FAILED") {
    return { ok: true, status: transaction.status, changed: false };
  }

  // Ambil status otoritatif dari Midtrans. Bila gagal → tidak ubah apa pun.
  let verified = null;
  try {
    verified = await getTransactionStatus(orderId);
  } catch (error) {
    console.warn(`[reconcile] Get Status gagal untuk ${orderId}:`, error.message);
  }
  if (!verified || !verified.transaction_status) {
    return { ok: true, status: transaction.status, changed: false };
  }

  // Proteksi: nominal harus sesuai catatan transaksi.
  if (Math.round(parseFloat(verified.gross_amount)) !== transaction.amount) {
    console.warn(
      `[reconcile] Gross amount mismatch ${orderId}: notif=${verified.gross_amount} vs db=${transaction.amount}`
    );
    return { ok: false, mismatch: true, status: transaction.status, changed: false };
  }

  let finalStatus = mapMidtransStatus(verified.transaction_status, verified.fraud_status);
  if (finalStatus === "SUCCESS" && String(verified.status_code) !== "200") {
    finalStatus = "PENDING";
  }

  // Tidak ada perubahan status → selesai.
  if (finalStatus === transaction.status) {
    return { ok: true, status: finalStatus, changed: false };
  }

  const paidAt = finalStatus === "SUCCESS" ? new Date() : null;
  const claimMeta = {
    paidAt,
    midtransTransactionId: verified.transaction_id,
    paymentType: verified.payment_type,
  };

  const pkg = transaction.package;
  const isPerInvitation = !!transaction.invitationId;
  const isReseller = pkg?.saleType === "RESELLER";
  const needsFulfillment = finalStatus === "SUCCESS" || finalStatus === "REFUNDED";

  // Transisi tanpa efek samping (mis. FAILED) → cukup klaim status secara atomik.
  if (!needsFulfillment) {
    const claimedOnly = await claimTransactionTransition(
      orderId,
      transaction.status,
      finalStatus,
      claimMeta
    );
    return { ok: true, status: finalStatus, changed: claimedOnly === 1 };
  }

  // SUCCESS/REFUNDED: klaim status + pemenuhan (grant/revoke) dijalankan dalam
  // SATU transaksi DB. Bila pemenuhan gagal, klaim status ikut ROLLBACK →
  // transaksi tetap di status semula (PENDING) sehingga webhook/polling
  // berikutnya mengulang. Ini mencegah kondisi "sudah bayar tapi belum
  // ter-fulfill" yang tak terpulihkan. Klaim atomik (updateMany where status=
  // fromStatus) tetap menjamin exactly-once saat webhook & polling bersamaan.
  const claimed = await db.$transaction(async (tx) => {
    const n = await claimTransactionTransition(
      orderId,
      transaction.status,
      finalStatus,
      claimMeta,
      tx
    );
    if (n === 0) return 0; // sudah diproses pemanggil lain

    if (finalStatus === "SUCCESS") {
      if (isPerInvitation) {
        await grantEntitlementFromPackage(
          {
            invitationId: transaction.invitationId,
            ownerUserId: transaction.userId,
            packageId: transaction.packageId,
            source: "PURCHASE",
            durationDays: pkg.durationDays,
            transactionId: transaction.id,
          },
          tx
        );
      } else if (isReseller) {
        await createResellerCredit(
          {
            agencyUserId: transaction.userId,
            packageId: transaction.packageId,
            quantityTotal: transaction.quantity,
            transactionId: transaction.id,
          },
          tx
        );
      } else {
        await upsertActiveSubscription(
          {
            userId: transaction.userId,
            packageId: transaction.packageId,
            durationDays: pkg.durationDays,
          },
          tx
        );
      }
    } else {
      // REFUNDED
      if (isPerInvitation) {
        await revokeEntitlementsByTransactionId(transaction.id, tx);
      } else if (!isReseller) {
        await revokeActiveSubscription(
          { userId: transaction.userId, packageId: transaction.packageId },
          tx
        );
      }
      // Reseller: kredit TIDAK dicabut otomatis (grosir bisa sudah sebagian
      // dipakai untuk undangan klien yang live). Notifikasi tinjauan manual
      // dikirim SETELAH transaksi commit (lihat di bawah) — jangan I/O jaringan
      // di dalam transaksi DB.
    }

    return n;
  });

  if (claimed === 0) {
    // Sudah diproses pihak lain (webhook/polling bersamaan).
    return { ok: true, status: finalStatus, changed: false };
  }

  const mode = isPerInvitation ? "eceran" : isReseller ? "reseller" : "langganan";
  console.log(`[${finalStatus}] Pemenuhan ${mode} selesai (Order ID: ${orderId})`);

  // Refund reseller: kredit tidak dicabut otomatis → catat ke log server + email
  // best-effort ke admin agar tinjauan manual tidak terlewat. Dijalankan di luar
  // transaksi DB dan hanya setelah transisi benar-benar terjadi (claimed !== 0).
  if (isReseller && finalStatus === "REFUNDED") {
    await notifyResellerRefundForReview({ orderId, transaction, pkg });
  }

  return { ok: true, status: finalStatus, changed: true };
}

/**
 * Notifikasi "tinjau manual" saat sebuah transaksi RESELLER di-refund.
 * Kredit lisensi grosir sengaja TIDAK dicabut otomatis (bisa sudah sebagian
 * dipakai untuk undangan klien yang sudah aktif), jadi admin perlu meninjau &
 * memutuskan reclaim secara manual.
 *
 * Best-effort: selalu menulis log server; mengirim email bila SUPER_ADMIN_EMAIL
 * di-set. Tidak pernah melempar error (tidak boleh mengganggu alur pembayaran).
 */
async function notifyResellerRefundForReview({ orderId, transaction, pkg }) {
  const detail = [
    `Order ID    : ${orderId}`,
    `Agency user : ${transaction.userId}`,
    `Paket       : ${pkg?.name || transaction.packageId}`,
    `Qty lisensi : ${transaction.quantity}`,
    `Nominal     : ${transaction.amount}`,
  ];
  console.warn(
    `[ADMIN-REVIEW] Refund RESELLER — kredit TIDAK dicabut otomatis, tinjau manual.\n  ${detail.join(
      "\n  "
    )}`
  );

  const adminEmail = process.env.SUPER_ADMIN_EMAIL;
  if (!adminEmail) return; // tak ada tujuan email → cukup log server.

  try {
    await sendEmail({
      to: adminEmail,
      subject: `[IKARA] Tinjau kredit reseller — refund Order ${orderId}`,
      html: `
        <h2>Refund reseller perlu ditinjau</h2>
        <p>Sebuah transaksi <strong>reseller</strong> baru saja berstatus
        <strong>REFUNDED</strong>. Kredit lisensi <strong>tidak dicabut otomatis</strong>
        karena bisa sudah sebagian dipakai untuk undangan klien yang sudah aktif.
        Mohon tinjau dan putuskan reclaim secara manual.</p>
        <ul>
          <li><strong>Order ID:</strong> ${orderId}</li>
          <li><strong>Agency user ID:</strong> ${transaction.userId}</li>
          <li><strong>Paket:</strong> ${pkg?.name || transaction.packageId}</li>
          <li><strong>Qty lisensi:</strong> ${transaction.quantity}</li>
          <li><strong>Nominal:</strong> ${transaction.amount}</li>
        </ul>
      `,
    });
  } catch (error) {
    console.error(
      "[ADMIN-REVIEW] Gagal kirim email notifikasi refund reseller:",
      error?.message
    );
  }
}
