import "server-only";
import { db } from "@/lib/db";
import crypto from "crypto";

/**
 * Generate a random 8-character unique hex code for guest identification
 */
export function generateUniqueCode() {
  return crypto.randomBytes(4).toString("hex");
}

/**
 * Create a single guest
 */
export async function createGuest({ invitationId, name, whatsapp }) {
  return db.guest.create({
    data: {
      invitationId,
      name,
      whatsapp: whatsapp || null,
      uniqueCode: generateUniqueCode(),
      isOpened: false,
    },
  });
}

/**
 * Create multiple guests in bulk
 * guestsList is an array of objects: { name, whatsapp }
 */
export async function createGuestsBulk(invitationId, guestsList) {
  // Generate codes and construct data
  const data = guestsList.map((g) => ({
    invitationId,
    name: g.name.trim(),
    whatsapp: g.whatsapp ? g.whatsapp.trim() : null,
    uniqueCode: generateUniqueCode(),
  }));

  // Prisma createMany is supported on PostgreSQL
  return db.guest.createMany({
    data,
    skipDuplicates: true,
  });
}

/**
 * Hitung jumlah tamu sebuah undangan (untuk penegakan kuota MAX_GUESTS).
 */
export async function countGuestsByInvitationId(invitationId) {
  return db.guest.count({ where: { invitationId } });
}

/**
 * Get all guests for an invitation, including their RSVP status
 */
export async function getGuestsByInvitationId(invitationId) {
  return db.guest.findMany({
    where: { invitationId },
    // RSVP: hanya field yang dipakai tabel/stat/ekspor manajemen tamu
    // (attendance, pax, message) — bukan baris RSVP penuh.
    include: {
      rsvp: { select: { attendance: true, pax: true, message: true } },
    },
    orderBy: {
      createdAt: "desc",
    },
  });
}

/**
 * Find a guest by uniqueCode
 */
export async function getGuestByCode(uniqueCode) {
  return db.guest.findUnique({
    where: { uniqueCode },
    include: { rsvp: true },
  });
}

/**
 * Update a guest's basic info (name, whatsapp)
 */
export async function updateGuest(guestId, data) {
  const { name, whatsapp } = data;
  return db.guest.update({
    where: { id: guestId },
    data: {
      name,
      whatsapp: whatsapp || null,
    },
  });
}

/**
 * Delete a guest
 */
export async function deleteGuest(guestId) {
  return db.guest.delete({
    where: { id: guestId },
  });
}

/**
 * Mengambil identitas kepemilikan seorang tamu (lewat undangan induknya)
 * untuk keperluan cek otorisasi. Hanya memuat field yang dibutuhkan `can()`.
 * @param {string} guestId
 * @returns {Promise<{ id: string, invitationId: string, invitation: { userId: string } } | null>}
 */
export async function getGuestWithOwner(guestId) {
  return db.guest.findUnique({
    where: { id: guestId },
    select: {
      id: true,
      invitationId: true,
      invitation: { select: { userId: true } },
    },
  });
}

/**
 * Track when a guest opens the invitation
 */
export async function trackGuestOpen(uniqueCode) {
  // Satu tulisan (tanpa baca dulu): tandai "dibuka" HANYA bila belum, sehingga
  // timestamp buka pertama tetap terjaga & operasi idempotent. Baris tak
  // ditemukan atau sudah dibuka → count 0 (tracking bersifat best-effort).
  const result = await db.guest.updateMany({
    where: { uniqueCode, isOpened: false },
    data: { isOpened: true, openedAt: new Date() },
  });
  return result.count; // 1 = baru ditandai; 0 = sudah dibuka / tidak ditemukan
}
