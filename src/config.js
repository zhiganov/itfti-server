export const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || 'https://mcp.itfti.org';
export const PORT = Number(process.env.PORT) || 3000;
export const DATA_DIR = process.env.DATA_DIR || '/data';
export const JETSTREAM_URL =
  process.env.JETSTREAM_URL || 'wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=org.itfti.profile';
export const RELAY_URL = process.env.RELAY_URL || 'https://relay1.us-east.bsky.network';
