// The server-only page extension keeps the checkout proxy out of static exports.
import { createAvatarCheckoutProxy } from '../checkout-proxy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const handle = createAvatarCheckoutProxy(process.env);
export const GET = handle;
export const POST = handle;
