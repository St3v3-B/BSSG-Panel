DROP INDEX "activity_user_idx";--> statement-breakpoint
DROP INDEX "activity_server_idx";--> statement-breakpoint
DROP INDEX "activity_action_idx";--> statement-breakpoint
CREATE INDEX "activity_meta_server_uuid_idx" ON "activity_log" USING btree (("metadata"->>'serverUuid'),"id") WHERE ("activity_log"."metadata"->>'serverUuid') is not null;--> statement-breakpoint
CREATE INDEX "api_keys_user_idx" ON "api_keys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "backups_s3_target_idx" ON "backups" USING btree ("s3_target_id");--> statement-breakpoint
CREATE INDEX "notifications_server_idx" ON "notifications" USING btree ("server_id") WHERE "notifications"."server_id" is not null;--> statement-breakpoint
CREATE INDEX "schedules_server_idx" ON "schedules" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "servers_template_idx" ON "servers" USING btree ("template_id");--> statement-breakpoint
CREATE INDEX "sftp_credentials_server_idx" ON "sftp_credentials" USING btree ("server_id");--> statement-breakpoint
CREATE INDEX "activity_user_idx" ON "activity_log" USING btree ("user_id","id");--> statement-breakpoint
CREATE INDEX "activity_server_idx" ON "activity_log" USING btree ("server_id","id");--> statement-breakpoint
CREATE INDEX "activity_action_idx" ON "activity_log" USING btree ("action" text_pattern_ops);