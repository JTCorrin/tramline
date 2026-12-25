# Supabase

Supabase has three addresses, and it helps to keep them apart:

| What                                                        | Where                                        | Used by                                                                                                          |
| ----------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **The API** (Auth, REST, Realtime, Storage, Edge Functions) | The `kong` service's public domain           | Your app: it's the URL you give `createClient(url, anonKey)`                                                     |
| **Studio**, the dashboard                                   | No public domain: it has no login of its own | You: click **Open** on the `studio` service (see [Open a private service](networking.md#open-a-private-service)) |
| **Your app**                                                | Wherever you run it, on Tramline or not      | Your users                                                                                                       |

**Site URL** (asked when you install it) is the third one: **your own app**, the one your users sign in to, not Supabase's API or Studio. Auth's emails (confirm your address, reset your password, magic links) send people back there. Keep the default (`http://localhost:3000`) while you try it out, then change `SITE_URL` on the `auth` service and deploy. Put any other addresses Auth may send people to (a staging site, say) in **Other redirect URLs**.

The keys are on the `auth` service: `ANON_KEY` is safe in a browser; `SERVICE_ROLE_KEY` (sealed) bypasses row-level security, so keep it on servers. To give the API a name of your own, publish one on `kong` (see [Reach a service](networking.md)) and deploy: Supabase's URLs follow it.

## Edge Functions

The `functions` service runs Supabase's edge runtime behind Kong, at `https://<kong's domain>/functions/v1/<name>`, as on Supabase's own platform. It starts with one example, `hello`. `supabase.functions.invoke('hello', { body: { name: 'you' } })` calls it, sending the signed-in user's token or the anon key. A call without either is turned away; list any functions anyone may call (a payment provider's webhook, say) in `FUNCTIONS_WITHOUT_JWT` on `functions`, separated by commas.

Functions get `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` and `SUPABASE_DB_URL`, all on Tramline's private network. Add any secrets of your own as variables on `functions`.

To publish your own functions, keep them in your repository as the Supabase CLI lays them out (`supabase/functions/<name>/index.ts`), and:

1. Add `functions.Dockerfile` next to the `supabase` folder:

   ```dockerfile
   FROM supabase/edge-runtime:v1.79.2
   COPY supabase/functions /home/deno/functions
   ```

2. On the `functions` service, open **Settings → Source** and click **Connect a repository**. Choose the repository and branch.
3. Under **Build**, set **Builder** to Dockerfile and **Dockerfile path** to `functions.Dockerfile`, then deploy.

Every push to that branch then builds and deploys your functions. The router and the `hello` example stay, as Tramline writes them in when the service starts, so don't call one of yours `hello`.

Templates are copied when you install them, so a Supabase project made before Edge Functions were added doesn't have them. If it holds nothing you need, delete the project and install the template again.
