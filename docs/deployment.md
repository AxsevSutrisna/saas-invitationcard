# Deployment & Provisioning Database

Panduan menyiapkan database dan men-deploy IKARA ke produksi.

> **Model skema: `db push`, bukan `migrate`.** Project ini **tidak** memiliki
> folder `prisma/migrations/`. Skema disinkronkan langsung dari
> [`prisma/schema.prisma`](../prisma/schema.prisma) ke database dengan
> `prisma db push`. Artinya **`prisma migrate deploy` TIDAK dipakai** — jangan
> menjalankannya di pipeline deploy (akan gagal karena tak ada migration).

---

## 1. Perintah provisioning (sudah jadi script npm)

| Script | Isi | Kapan dipakai |
|---|---|---|
| `npm run db:push` | `prisma db push` | Sinkron skema → DB |
| `npm run db:generate` | `prisma generate` | Generate Prisma Client ke output kustom `src/generated/prisma` |
| `npm run db:seed` | `prisma db seed` | Isi katalog awal (fitur, paket, tema, super-admin) |
| `npm run db:provision` | `db push && generate && seed` | **Provisioning sekali jalan** |

`prisma db seed` membaca perintah seed dari [`prisma.config.ts`](../prisma.config.ts)
(`node -r dotenv/config prisma/seed.js`), jadi `DATABASE_URL` termuat otomatis.

---

## 2. Urutan deploy produksi (first deploy)

Jalankan terhadap **`DATABASE_URL` produksi** dan env produksi lengkap (lihat
[README §12](../README.md#12-environment-variables) — wajib: `DATABASE_URL`,
`AUTH_SECRET`, `NEXT_PUBLIC_APP_URL`, kredensial R2/Midtrans/Resend; untuk host
non-Vercel tambahkan `AUTH_TRUST_HOST=true`).

```bash
# 1. Install dependency (bersih, sesuai lockfile)
npm ci

# 2. Provision database: sinkron skema + generate client + seed katalog
npm run db:provision
#   setara: prisma db push && prisma generate && prisma db seed

# 3. Build & jalankan
npm run build
npm start                  # atau platform (Vercel) yang menjalankan build/start
```

> **Build & Prisma Client.** `prisma db push` **tidak** otomatis men-`generate`
> client ke output kustom, sehingga `db:provision` menyertakan `prisma generate`.
> Karena `src/generated/prisma` **gitignored**, build di lingkungan fresh (CI/
> Vercel) WAJIB menjalankan `prisma generate` sebelum `next build`. Bila
> provisioning DB dilakukan terpisah dari build (mis. build di CI tanpa akses DB
> saat generate), pastikan `prisma generate` tetap berjalan di tahap build —
> disarankan menambah `"postinstall": "prisma generate"` di `package.json`
> (ditangani di item checklist tersendiri).

> Catatan repo ([`AGENTS.md`](../AGENTS.md)): `npm run build`/`npm run dev`
> dijalankan **manual oleh pengguna/CI**, tidak otomatis oleh agent.

---

## 3. Re-provisioning (update setelah deploy)

| Perubahan | Perintah | Catatan |
|---|---|---|
| Ubah `schema.prisma` | `npm run db:push && npm run db:generate` | Lalu re-build |
| Ubah katalog di `prisma/seed.js` (fitur/paket/tema) | `npm run db:seed` | **Upsert** — lihat peringatan di bawah |
| Ubah katalog saat berjalan (prod) | **Admin → Paket & Fitur** | Tanpa deploy; tanpa re-seed |

**Peringatan re-seed di produksi.** `seed.js` bersifat idempotent (`upsert`), tetapi:

- Menimpa field paket/fitur/tema **seeded** kembali ke nilai di `seed.js` — jadi
  bila harga/kuota/bullet paket sudah diubah lewat **Admin**, re-seed akan
  **menimpanya**. Di prod, ubah katalog via Admin, bukan re-seed.
- **Me-reset password super-admin** ke nilai `SUPER_ADMIN_PASSWORD` (default
  `ikara2026!`) setiap kali dijalankan → **rotasi/ganti password admin** setelah
  provisioning pertama, dan jangan re-seed sembarangan.

---

## 4. Konsekuensi model `db push` (tanpa migrations)

- **Tidak ada history/rollback.** `db push` menyamakan DB dengan `schema.prisma`
  saat itu; tidak ada berkas migrasi yang bisa di-`revert`.
- **Perubahan destruktif berisiko kehilangan data** (hapus/rename kolom/tabel,
  ganti tipe). `db push` interaktif akan memperingatkan; di CI non-interaktif ia
  butuh `--accept-data-loss`. **Jangan** pakai flag itu membabi buta di prod.
- **Selalu backup DB** sebelum perubahan skema besar di produksi.
- **Bila kelak butuh migration history/rollback**, baseline bisa dibuat dengan
  `prisma migrate diff` / `prisma migrate dev` lalu beralih ke
  `prisma migrate deploy` di pipeline. Belum dilakukan untuk v1.

---

## 5. Ringkas

- Provisioning v1 = **`npm run db:provision`** (push → generate → seed) terhadap DB prod.
- **Jangan** `prisma migrate deploy` (tidak ada migrations).
- Setelah go-live, kelola katalog via **Admin**, bukan re-seed.
- Rotasi password super-admin setelah seed pertama.
