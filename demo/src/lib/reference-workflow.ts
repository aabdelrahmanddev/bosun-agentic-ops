import { readFile } from 'node:fs/promises';
import {
  type JsonObject,
  JsonObjectSchema,
  JsonSchemaSchema,
  type WorkflowDraft,
  WorkflowSpecSchema,
} from '@bosun/contracts';

/**
 * The reference Workflow Spec for the demo task, written and reviewed by a person
 * (`workflows/manifest-discrepancy/workflow.v1.json`), with the SOPs and the trigger schema it refers to.
 *
 * It is the stage-4 fallback the design names (§13.6): when the live draft does not pass validation, the
 * presenter says so and continues with this spec, labelled as the fallback. It is an input the platform
 * validates, compiles and runs like any other: no model output is recorded in it, and every model call of the
 * run still happens live.
 */

const WORKFLOW_DIR = new URL('../../../workflows/manifest-discrepancy/', import.meta.url);
export const REFERENCE_SPEC_FILE = new URL('workflow.v1.json', WORKFLOW_DIR);
export const SAMPLE_MANIFEST_FILE = new URL('samples/manifest-HF-SEA-10023.json', WORKFLOW_DIR);

/** Reads the reference spec with every file it refers to, keyed by the path as the spec writes it. */
export async function loadReferenceWorkflow(): Promise<WorkflowDraft> {
  const spec = WorkflowSpecSchema.parse(JSON.parse(await readFile(REFERENCE_SPEC_FILE, 'utf8')));
  const sops: Record<string, string> = {};
  for (const agent of spec.agents) {
    sops[agent.sop] = await readFile(new URL(agent.sop, REFERENCE_SPEC_FILE), 'utf8');
  }
  const path = spec.trigger.schema;
  const schema = JsonSchemaSchema.parse(
    JSON.parse(await readFile(new URL(path, REFERENCE_SPEC_FILE), 'utf8')),
  );
  return { spec, sops, schemas: { [path]: schema } };
}

/**
 * The carrier's manifest as the carrier's system sends it: the raw bytes of the sample file. The runner
 * signs and posts exactly these bytes, so the signature covers what the platform receives.
 */
export async function sampleManifest(): Promise<{ raw: string; input: JsonObject }> {
  const raw = await readFile(SAMPLE_MANIFEST_FILE, 'utf8');
  const input = JsonObjectSchema.parse(JSON.parse(raw));
  return { raw, input };
}
