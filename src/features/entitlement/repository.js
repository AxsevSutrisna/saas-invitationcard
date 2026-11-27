import "server-only";
import { db } from "@/lib/db";

/**
 * Repository - Entitlement Data Access Layer.
 * Mengelola akses tabel Entitlement, Feature, PackageFeature via Prisma.
 */

// Bentuk relasi paket + fitur yang dipakai berulang untuk membangun snapshot.
// Untuk BUNDLE, ikut tarik fitur tiap item agar bisa digabung.
const packageFeatureInclude = {
  packageFeatures: { include: { feature: true } },
  bundleItems: {
    include: {
      item: { include: { packageFeatures: { include: { feature: true } } } },
    },
  },
};

/** Ambil paket beserta relasi fitur (untuk membangun peta/snapshot fitur). */
export async function findPackageWithFeatures(packageId, client = db) {
  if (!packageId) return null;
  return client.package.findUnique({
    where: { id: packageId },
    include: packageFeatureInclude,
  });
}

/**
 * SELURUH entitlement aktif sebuah undangan — dipakai untuk menggabungkan hak
 * dari paket dasar + add-on (fitur bertumpuk).
 */
export async function findActiveEntitlementsByInvitationId(invitationId) {
  return db.entitlement.findMany({
    where: {
      invitationId,
      status: "ACTIVE",
      validUntil: { gt: new Date() },
    },
    orderBy: { validUntil: "desc" },
  });
}

/** Buat satu baris entitlement baru. */
export async function createEntitlement(data, client = db) {
  return client.entitlement.create({ data });
}

/**
 * Cabut (REVOKE) entitlement aktif yang berasal dari sebuah transaksi.
 * Dipakai saat pembelian eceran di-refund. Aman/no-op bila tidak ada yang cocok.
 * @returns {Promise<number>} jumlah entitlement yang dicabut
 */
export async function revokeEntitlementsByTransactionId(transactionId, client = db) {
  if (!transactionId) return 0;
  const result = await client.entitlement.updateMany({
    where: { transactionId, status: "ACTIVE" },
    data: { status: "REVOKED" },
  });
  return result.count;
}
