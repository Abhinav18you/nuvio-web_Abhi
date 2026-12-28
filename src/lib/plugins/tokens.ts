import { serviceToken } from "#lib/services/container.js";
import type { PluginStore } from "./store.ts";

export const PLUGIN_STORE = serviceToken<PluginStore>("PluginStore");
