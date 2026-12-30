// Vercel serverless entrypoint: serves the same Hono application as `npm start`.
// Set CORDON_DATA_DIR=/tmp/cordon-data on Vercel (ephemeral filesystem), plus
// distinct CORDON_OWNER_SECRET / CORDON_AUDITOR_SECRET / CORDON_PROVIDER_SECRET
// and CORDON_DATA_KEY as project Environment Variables.
export { app as default } from './server.bundle.mjs';
