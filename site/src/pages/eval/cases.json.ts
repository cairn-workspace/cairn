import { library } from '../../lib/eval-library.mjs';

export const GET = () =>
  new Response(JSON.stringify(library, null, 2), {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
