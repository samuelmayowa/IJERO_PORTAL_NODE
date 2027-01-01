// Always load the environment file belonging to this project. This avoids
// dotenv silently reading a different .env when XAMPP/PM2 starts Node from
// another working directory.
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

dotenv.config({
  path: path.join(projectRoot, ".env"),
  override: true,
});

export const PROJECT_ROOT = projectRoot;
