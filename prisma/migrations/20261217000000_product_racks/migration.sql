-- Rak tambahan per barang (tabel baru; tidak mengubah tabel yang ada).
CREATE TABLE IF NOT EXISTS "ProductRack" (
    "productId" INTEGER NOT NULL,
    "locationId" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "ProductRack_pkey" PRIMARY KEY ("productId","locationId")
);
CREATE INDEX IF NOT EXISTS "ProductRack_locationId_idx" ON "ProductRack"("locationId");
ALTER TABLE "ProductRack" ADD CONSTRAINT "ProductRack_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "ProductRack" ADD CONSTRAINT "ProductRack_locationId_fkey" FOREIGN KEY ("locationId") REFERENCES "Location"("id") ON DELETE CASCADE ON UPDATE CASCADE;
