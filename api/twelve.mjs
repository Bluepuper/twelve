import { createHostedServer } from '../server/hosted.mjs'

// Vercel owns the listener. Read only the function's environment at runtime.
export default createHostedServer({ apiKey: process.env.TWELVE_DATA_API_KEY })
