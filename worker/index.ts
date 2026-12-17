// vatscope on Cloudflare Workers: scope's worker with vatscope's provider (vatsim.ts). The page, map files and airport
// data are static assets built by scope's tools/build_site.py; see the README.
import { scope } from "../../scope/worker/src";
import { provider } from "./vatsim";

export default scope(() => provider());
