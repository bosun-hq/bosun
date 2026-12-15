CREATE INDEX "thread_purge_objects_blob" ON "thread_purge_objects" USING btree ("account","blob");--> statement-breakpoint
CREATE INDEX "thread_purge_objects_retry" ON "thread_purge_objects" USING btree ("retry_at");--> statement-breakpoint
CREATE INDEX "meta_checkpoint_pins_thread" ON "meta_checkpoint_pins" USING btree ("account","thread");