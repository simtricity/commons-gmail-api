#!/usr/bin/env -S deno run --allow-net --allow-env --allow-read --allow-write --allow-run=open,xdg-open

/**
 * The CLI as a checkout of the repository runs it (`deno task cli`): the published CLI
 * (`cli/mod.ts`) plus the organise verbs, which are not published yet. Not part of the package.
 * @module
 */

import { main } from "./mod.ts";
import { envDeps, runOrganise } from "./organise.ts";

await main(Deno.args, { organise: (argv) => runOrganise(argv, envDeps) });
