export const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://mcp.itfti.org';
export const PORT = Number(process.env.PORT) || 3000;
export const DATA_DIR = process.env.DATA_DIR || '/data';
export const JETSTREAM_URL =
  process.env.JETSTREAM_URL || 'wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=org.itfti.profile';
// Both or neither: without them no telemetry is collected (src/telemetry.js).
export const AXIOM_TOKEN = process.env.AXIOM_TOKEN;
export const AXIOM_DATASET = process.env.AXIOM_DATASET;
export const AXIOM_URL = process.env.AXIOM_URL || 'https://eu-central-1.aws.edge.axiom.co/v1/traces';
export const RELAY_URL = process.env.RELAY_URL || 'https://relay1.us-east.bsky.network';
