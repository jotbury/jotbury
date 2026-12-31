-- CreateTable
CREATE TABLE "page_shares" (
    "id" TEXT NOT NULL,
    "page_id" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "permission" TEXT NOT NULL DEFAULT 'view',
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "page_shares_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "page_shares_page_id_key" ON "page_shares"("page_id");

-- CreateIndex
CREATE UNIQUE INDEX "page_shares_token_key" ON "page_shares"("token");

-- AddForeignKey
ALTER TABLE "page_shares" ADD CONSTRAINT "page_shares_page_id_fkey" FOREIGN KEY ("page_id") REFERENCES "pages"("id") ON DELETE CASCADE ON UPDATE CASCADE;
