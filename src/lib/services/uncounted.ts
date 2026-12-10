// Silikon/casing hanya dicatat letaknya: jumlahnya tidak dihitung, jadi tidak pernah "habis" atau mengurangi stok.
export const isUncounted = (name: string) => /\b(?:silikon|silicon|softcase|hardcase|casing|case)\b/i.test(name);
