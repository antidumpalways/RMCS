const ERRORS = {
  NOT_FOUND: [404, 'Tidak ditemukan.', 'Periksa alamat operasi.'],
  METHOD_NOT_ALLOWED: [405, 'Gunakan POST.', 'Kirim ulang dengan POST.'],
  PAYLOAD_TOO_LARGE: [413, 'Permintaan terlalu besar.', 'Perkecil permintaan.'],
  INVALID_REQUEST: [400, 'Isi permintaan tidak sesuai kontrak.', 'Perbaiki parameter sesuai skema tool.'],
  UNAUTHENTICATED: [401, 'Tanda tangan permintaan ditolak.', 'Periksa kunci, audience, jam, dan cara menandatangani.'],
  REPLAYED: [409, 'Permintaan yang sama sudah pernah diterima.', 'Buat nonce dan tanda tangan baru.'],
  FORBIDDEN: [403, 'Identitas ini tidak diizinkan.', 'Owner perlu mendaftarkan atau mengaktifkan ulang binding.'],
  RATE_LIMITED: [429, 'Terlalu banyak permintaan.', 'Tunggu satu menit.'],
  WRITE_DISABLED: [403, 'Penulisan belum diaktifkan. Tidak ada data yang diubah.', 'Pencatatan lewat Dot belum tersedia; jangan menganggap sudah tersimpan.'],
  FEATURE_DISABLED: [403, 'Fitur ini belum diaktifkan karena aturannya belum disetujui owner.', 'Gunakan jenis catatan lain.'],
  RESULT_TOO_LARGE: [400, 'Data pada rentang ini terlalu banyak.', 'Persempit rentang tanggal.'],
  INTERNAL: [500, 'Terjadi gangguan di server.', 'Coba lagi; sertakan trace_id bila berulang.'],
} as const;

export type RcellErrorCode = keyof typeof ERRORS;

export class RcellError extends Error {
  constructor(readonly code: RcellErrorCode, readonly detail?: string) { super(code); }
}

export function errorResponse(code: RcellErrorCode, traceId: string, detail?: string): Response {
  const [status, message, nextAction] = ERRORS[code];
  return Response.json({ ok: false, trace_id: traceId, error: { code, message: detail ? `${message} ${detail}` : message, next_action: nextAction } },
    { status, headers: { 'cache-control': 'no-store' } });
}
