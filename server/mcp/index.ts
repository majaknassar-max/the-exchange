// The site's MCP sets (requests from the MCP page). Each set lives in its own
// file in this folder and is added to mcpSets below under its top-level name.
// The platform serves mcpSets beside routers.ts (_core/app-router.ts), and a
// request from the MCP page may write only in this folder.
import { router } from "../_core/trpc";

export const mcpSets = router({});
