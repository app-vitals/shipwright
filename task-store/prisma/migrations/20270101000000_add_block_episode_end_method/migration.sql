-- block-reasons 3.1: the method and actor of the write that closed an episode.
-- Additive and nullable; earlier rows read back as NULL.
ALTER TABLE "BlockEpisode" ADD COLUMN "endedMethod" TEXT,
ADD COLUMN "endedActor" TEXT;
