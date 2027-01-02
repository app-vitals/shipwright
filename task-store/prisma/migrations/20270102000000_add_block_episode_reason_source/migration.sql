-- block-reasons 5.1: how a block reason arrived, and the method of the write
-- that opened the episode. Additive and nullable; earlier rows read back as NULL.
ALTER TABLE "BlockEpisode" ADD COLUMN "reasonSource" TEXT,
ADD COLUMN "startedMethod" TEXT;
