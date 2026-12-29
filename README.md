# Saakhuvan Eco Retreat — Hotel & Restaurant Portfolio

Responsive React portfolio for Saakhuvan Eco Retreat. It uses the logo and property photos supplied by the client. Restaurant photos were not included in the supplied set, so the restaurant area uses retreat and grounds photography. The page uses the client-provided Instagram handle and the public Google listing for location context. Room and facility information is summarized from a third-party property listing and should be confirmed with the client before publication. A client phone number, email address, and restaurant hours were not supplied, so they are not shown.

## Run locally

1. Install Node.js (LTS).
2. In this folder, run `npm install`.
3. Run `npm run dev` and open the Vite URL it prints.

The contact form posts to the local Express service. Each enquiry is saved to PostgreSQL and emailed to the retreat team when SMTP is configured. Copy `.env.example` to `.env` and enter the PostgreSQL connection string, admin password, and SMTP settings. Keep `.env` private; never put these secrets in React or commit the file. Open `/admin` and enter `ADMIN_KEY` to view the latest 500 enquiries. For hosted PostgreSQL providers that require SSL, set `DATABASE_SSL=true`.

Visitors can attach up to three PDF, PNG, or JPEG files (5 MB each). Files are stored in a private Neon Object Storage bucket named `enquiries`; the admin page returns short-lived download links. Create that bucket on the Neon branch, then set `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_REGION`, and `S3_BUCKET` in `.env` and the Render environment. Use a fresh Neon storage credential with `storage:read` and `storage:write` scopes. Rotate any storage keys shared in chat before adding credentials.

## Client details to confirm

Confirm the address, room facilities, meal plan, and distance details against the client-approved information. Add the client's phone number, email, and opening hours if they want them displayed. Replace or supplement the client photos in `public/client` as needed. Update the SEO title and description in `index.html`.
