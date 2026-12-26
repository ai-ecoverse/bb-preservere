import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { type ThreadState, toMetadata } from './state.ts';

export type Sdk = BbPluginApi['sdk'];

const executionSchema = z.object({
  model: z.string().min(1),
  reasoningLevel: z.string().nullish(),
  permissionMode: z.string().nullish(),
});

export const requestDataSchema = z.object({
  requestId: z.string().nullish(),
  execution: executionSchema,
});

export async function saveState(sdk: Sdk, threadId: string, state: ThreadState): Promise<void> {
  await sdk.threads.updatePluginMetadata({ threadId, set: toMetadata(state) });
}
