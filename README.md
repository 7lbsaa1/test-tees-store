# OVERPRINT — demo t-shirt store

Static storefront built with React + Vite + Tailwind, using the 21st.dev clothing-rail hero and the phosphor CRT 404.
Trial build for Omar.

## Orders

Orders are stored in Supabase (Postgres) and the shop is notified on Telegram by a
Supabase Edge Function. See `supabase/README.md` for the schema, the security rules
and how to restore a backup.
