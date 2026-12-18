import type { ActionItem } from '@forma-ai/schema';

export interface FormaPluginManifest {
  id: string;
  version: string;
  displayName: string;
  description?: string;
  actions: ActionItem[];
}

export function defineFormaPlugin(manifest: FormaPluginManifest): FormaPluginManifest {
  return manifest;
}
