import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import multer from 'multer';
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 3001);
app.use(express.json({ limit: '20kb' }));

const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.DATABASE_SSL === 'true' ? { rejectUnauthorized: false } : undefined })
  : null;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 3 } });
const allowedTypes = new Map([
  ['application/pdf', { extension: 'pdf', signature: (bytes) => bytes.toString('ascii', 0, 5) === '%PDF-' }],
  ['image/png', { extension: 'png', signature: (bytes) => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) }],
  ['image/jpeg', { extension: 'jpg', signature: (bytes) => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff }]
]);
const adminCookieName = 'saakhuvan_admin';
const adminCookieMaxAge = 60 * 60 * 24 * 365 * 10;
function adminSessionToken(adminKey) {
  return createHmac('sha256', adminKey).update('saakhuvan-enquiry-admin-session-v1').digest('base64url');
}
function secureEquals(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && timingSafeEqual(a, b);
}
function readCookie(req, name) {
  const prefix = `${name}=`;
  const pair = (req.headers.cookie || '').split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  if (!pair) return '';
  try {
    return decodeURIComponent(pair.slice(prefix.length));
  } catch {
    return '';
  }
}
function setAdminCookie(res, token, maxAge = adminCookieMaxAge) {
  res.setHeader('Set-Cookie', `${adminCookieName}=${encodeURIComponent(token)}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`);
}
function clearAdminCookie(res) {
  res.setHeader('Set-Cookie', `${adminCookieName}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
}
function isAdminAuthenticated(req, adminKey) {
  const session = readCookie(req, adminCookieName);
  return Boolean(session) && secureEquals(session, adminSessionToken(adminKey));
}
const storageConfigured = () => ['AWS_ENDPOINT_URL_S3', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_REGION', 'S3_BUCKET'].every((key) => process.env[key]);
const s3 = storageConfigured() ? new S3Client({
  endpoint: process.env.AWS_ENDPOINT_URL_S3,
  region: process.env.AWS_REGION,
  forcePathStyle: true,
  credentials: { accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY }
}) : null;

let schemaReady;
async function ensureSchema() {
  if (!pool) throw new Error('Database is not configured. Set DATABASE_URL.');
  schemaReady ||= (async () => {
    await pool.query(`CREATE TABLE IF NOT EXISTS enquiries (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      phone TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT 'General enquiry',
      message TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS enquiry_attachments (
      id BIGSERIAL PRIMARY KEY,
      enquiry_id BIGINT NOT NULL REFERENCES enquiries(id) ON DELETE CASCADE,
      object_key TEXT NOT NULL UNIQUE,
      filename TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
    await pool.query(`CREATE TABLE IF NOT EXISTS guest_feedback (
      id BIGSERIAL PRIMARY KEY,
      display_name TEXT NOT NULL,
      rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
      comment TEXT NOT NULL,
      consent_to_publish BOOLEAN NOT NULL DEFAULT FALSE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'hidden')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      moderated_at TIMESTAMPTZ
    )`);
  })();
  await schemaReady;
}

function safeFilename(filename) {
  return path.basename(filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120) || 'attachment';
}

app.get('/api/guest-feedback', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    await ensureSchema();
    const result = await pool.query(
      `SELECT id, display_name, rating, comment, created_at
       FROM guest_feedback WHERE status = 'approved'
       ORDER BY created_at DESC LIMIT 12`
    );
    return res.json({ feedback: result.rows });
  } catch (err) {
    console.error('Could not read guest feedback:', err.message);
    return res.status(503).json({ error: 'Guest feedback is temporarily unavailable.' });
  }
});

app.post('/api/guest-feedback', async (req, res) => {
  const { displayName, rating, comment, consentToPublish, website = '' } = req.body || {};
  if (website) return res.status(202).json({ ok: true });
  if (typeof displayName !== 'string' || typeof comment !== 'string' ||
      !Number.isInteger(Number(rating)) || Number(rating) < 1 || Number(rating) > 5 ||
      typeof consentToPublish !== 'boolean' || !consentToPublish ||
      !displayName.trim() || displayName.trim().length > 80 ||
      !comment.trim() || comment.trim().length > 1200) {
    return res.status(400).json({ error: 'Please enter your name, a 1–5 star rating, a short comment, and permission to publish it.' });
  }
  try {
    await ensureSchema();
    await pool.query(
      `INSERT INTO guest_feedback (display_name, rating, comment, consent_to_publish)
       VALUES ($1, $2, $3, TRUE)`,
      [displayName.trim(), Number(rating), comment.trim()]
    );
    return res.status(201).json({ ok: true });
  } catch (err) {
    console.error('Could not save guest feedback:', err.message);
    return res.status(503).json({ error: 'We could not save your feedback right now. Please try again later.' });
  }
});

app.post('/api/contact', upload.array('attachments', 3), async (req, res) => {
  const { name, email, phone = '', subject = 'General enquiry', message, website = '' } = req.body || {};
  const files = req.files || [];
  if (website) return res.json({ ok: true });
  if (![name, email, message].every((v) => typeof v === 'string' && v.trim()) ||
      typeof phone !== 'string' || typeof subject !== 'string' ||
      name.length > 120 || email.length > 254 || message.length > 5000 || phone.length > 40 || subject.length > 120) {
    return res.status(400).json({ error: 'Please provide a name, valid email, and message.' });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Please enter a valid email address.' });
  }
  if (files.length && !storageConfigured()) {
    return res.status(503).json({ error: 'File uploads are not configured yet. Please remove attachments and send your enquiry, or try again later.' });
  }
  const preparedFiles = [];
  for (const file of files) {
    const type = allowedTypes.get(file.mimetype);
    if (!type || !type.signature(file.buffer)) {
      return res.status(400).json({ error: 'Attachments must be valid PDF, PNG, or JPEG files (up to 5 MB each).' });
    }
    preparedFiles.push({ file, contentType: file.mimetype, extension: type.extension });
  }

  let enquiry;
  try {
    await ensureSchema();
    const inserted = await pool.query(
      'INSERT INTO enquiries (name, email, phone, subject, message) VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at',
      [name.trim(), email.trim(), phone.trim(), subject.trim(), message.trim()]
    );
    enquiry = inserted.rows[0];
    const storedObjects = [];
    try {
      for (const { file, contentType, extension } of preparedFiles) {
        const filename = safeFilename(file.originalname);
        const objectKey = `enquiries/${randomUUID()}.${extension}`;
        await s3.send(new PutObjectCommand({
          Bucket: process.env.S3_BUCKET,
          Key: objectKey,
          Body: file.buffer,
          ContentType: contentType,
          ContentDisposition: `attachment; filename="${filename}"`
        }));
        storedObjects.push(objectKey);
        await pool.query(
          'INSERT INTO enquiry_attachments (enquiry_id, object_key, filename, content_type, size_bytes) VALUES ($1, $2, $3, $4, $5)',
          [enquiry.id, objectKey, filename, contentType, file.size]
        );
      }
    } catch (err) {
      await Promise.allSettled(storedObjects.map((Key) => s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key }))));
      await pool.query('DELETE FROM enquiries WHERE id = $1', [enquiry.id]);
      throw err;
    }

    let emailSent = false;
    if (process.env.RESEND_API_KEY && process.env.CONTACT_TO) {
      try {
        const fileNames = preparedFiles.map(({ file }) => safeFilename(file.originalname));
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: process.env.RESEND_FROM || 'Saakhuvan enquiries <onboarding@resend.dev>',
            to: [process.env.CONTACT_TO],
            reply_to: email.trim(),
            subject: `Saakhuvan enquiry: ${subject.trim()}`,
            text: `Enquiry #${enquiry.id}\nName: ${name.trim()}\nEmail: ${email.trim()}\nPhone: ${phone.trim() || 'Not provided'}\nTopic: ${subject.trim()}\nAttachments: ${fileNames.length ? fileNames.join(', ') : 'None'}\n\n${message.trim()}`
          }),
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw new Error(`Resend API returned ${response.status}`);
        emailSent = true;
      } catch (err) {
        console.error('Contact email failed:', err.message);
      }
    }
    return res.json({ ok: true, emailSent });
  } catch (err) {
    console.error('Contact submission failed:', err.message);
    return res.status(503).json({ error: 'We could not save your message and attachments right now. Please try again or message Saakhuvan on Instagram.' });
  }
});

app.post('/api/admin/login', (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return res.status(503).json({ error: 'Admin access is not configured.' });
  if (typeof req.body?.password !== 'string' || !secureEquals(req.body.password, adminKey)) {
    return res.status(401).json({ error: 'Incorrect admin password.' });
  }
  setAdminCookie(res, adminSessionToken(adminKey));
  return res.json({ ok: true });
});

app.post('/api/admin/logout', (_req, res) => {
  clearAdminCookie(res);
  return res.json({ ok: true });
});

app.get('/api/admin/guest-feedback', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return res.status(503).json({ error: 'Admin access is not configured.' });
  if (!isAdminAuthenticated(req, adminKey)) return res.status(401).json({ error: 'Admin session required.' });
  res.set('Cache-Control', 'no-store');
  try {
    await ensureSchema();
    const result = await pool.query(
      `SELECT id, display_name, rating, comment, status, created_at
       FROM guest_feedback ORDER BY CASE status WHEN 'pending' THEN 0 ELSE 1 END, created_at DESC LIMIT 200`
    );
    return res.json({ feedback: result.rows });
  } catch (err) {
    console.error('Could not read admin guest feedback:', err.message);
    return res.status(503).json({ error: 'Could not load guest feedback.' });
  }
});

app.patch('/api/admin/guest-feedback/:id', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return res.status(503).json({ error: 'Admin access is not configured.' });
  if (!isAdminAuthenticated(req, adminKey)) return res.status(401).json({ error: 'Admin session required.' });
  const { status } = req.body || {};
  if (!/^\d+$/.test(req.params.id) || !['approved', 'hidden'].includes(status)) {
    return res.status(400).json({ error: 'Invalid feedback update.' });
  }
  try {
    await ensureSchema();
    const result = await pool.query(
      `UPDATE guest_feedback SET status = $1, moderated_at = NOW() WHERE id = $2
       RETURNING id, display_name, rating, comment, status, created_at`,
      [status, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Feedback not found.' });
    return res.json({ feedback: result.rows[0] });
  } catch (err) {
    console.error('Could not moderate guest feedback:', err.message);
    return res.status(503).json({ error: 'Could not update guest feedback.' });
  }
});

app.get('/api/submissions', async (req, res) => {
  const adminKey = process.env.ADMIN_KEY;
  if (!adminKey) return res.status(503).json({ error: 'Admin access is not configured.' });
  if (!isAdminAuthenticated(req, adminKey)) return res.status(401).json({ error: 'Admin session required.' });
  res.set('Cache-Control', 'no-store');
  try {
    await ensureSchema();
    const result = await pool.query('SELECT id, name, email, phone, subject, message, created_at FROM enquiries ORDER BY created_at DESC LIMIT 500');
    const ids = result.rows.map((row) => row.id);
    const attachments = ids.length
      ? (await pool.query('SELECT id, enquiry_id, object_key, filename, content_type, size_bytes FROM enquiry_attachments WHERE enquiry_id = ANY($1::bigint[]) ORDER BY id', [ids])).rows
      : [];
    const grouped = new Map();
    for (const attachment of attachments) {
      const url = s3 && storageConfigured()
        ? await getSignedUrl(s3, new GetObjectCommand({ Bucket: process.env.S3_BUCKET, Key: attachment.object_key }), { expiresIn: 900 })
        : null;
      const entry = { id: attachment.id, filename: attachment.filename, contentType: attachment.content_type, sizeBytes: attachment.size_bytes, url };
      grouped.set(attachment.enquiry_id, [...(grouped.get(attachment.enquiry_id) || []), entry]);
    }
    return res.json({ submissions: result.rows.map((row) => ({ ...row, attachments: grouped.get(row.id) || [] })) });
  } catch (err) {
    console.error('Could not read enquiries:', err.message);
    return res.status(503).json({ error: 'Could not load enquiries. Check the database and storage connection.' });
  }
});

app.use((err, _req, res, _next) => {
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'Each attachment must be 5 MB or smaller.' : 'Please attach no more than 3 files.';
    return res.status(400).json({ error: message });
  }
  console.error('Request failed:', err.message);
  return res.status(400).json({ error: 'We could not process that request.' });
});

app.use(express.static(path.resolve('dist')));
app.get(/.*/, (_req, res) => res.sendFile(path.resolve('dist/index.html')));

app.listen(port, () => console.log(`Contact service listening on http://localhost:${port}`));
