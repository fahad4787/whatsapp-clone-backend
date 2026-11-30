-- Channel posts can carry a photo, video, document or voice note.
ALTER TABLE "ChannelPost" ADD COLUMN "attachment" JSONB;
