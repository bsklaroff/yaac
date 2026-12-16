CREATE TABLE "deleted_projects" (
	"id" uuid PRIMARY KEY,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
