/**
 * Homelegance Contabo / S3-compatible uploads for order docs.
 *
 * Layout:
 *   order_downloads/{brand}/{orderId}/purchase_docs/{file}
 *   order_downloads/{brand}/{orderId}/shipping_docs/{file}
 */
import fs from 'fs';
import path from 'path';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

function env(key, fallback = '') {
  return String(process.env[key] || fallback).trim();
}

function parseUploadPath() {
  const uploadPath = env('UPLOAD_PATH');
  if (!uploadPath || !/^https?:\/\//i.test(uploadPath)) {
    return null;
  }
  const u = new URL(uploadPath);
  return {
    endpoint: `${u.protocol}//${u.host}`,
    bucket: u.pathname.replace(/^\/+|\/+$/g, ''),
  };
}

let client = null;

function getClient() {
  if (client) return client;
  const parsed = parseUploadPath();
  const accessKey = env('AWS_ACCESS_KEY_ID');
  const secretKey = env('AWS_SECRET_ACCESS_KEY');
  if (!parsed || !accessKey || !secretKey) {
    return null;
  }
  client = new S3Client({
    endpoint: parsed.endpoint,
    region: env('S3_REGION', 'usc1'),
    credentials: {
      accessKeyId: accessKey,
      secretAccessKey: secretKey,
    },
    forcePathStyle: true,
  });
  client.__bucket = parsed.bucket;
  return client;
}

export function isS3Configured() {
  return Boolean(getClient());
}

/** Safe startup summary (no secrets). */
export function getS3StartupInfo() {
  const parsed = parseUploadPath();
  const hasKeys = Boolean(env('AWS_ACCESS_KEY_ID') && env('AWS_SECRET_ACCESS_KEY'));
  if (!parsed || !hasKeys) {
    return { connected: false, endpoint: null, bucket: null, region: null };
  }
  return {
    connected: true,
    endpoint: parsed.endpoint,
    bucket: parsed.bucket,
    region: env('S3_REGION', 'usc1'),
  };
}

export function sanitizePathSegment(value, fallback = 'Unknown') {
  const s = String(value || '')
    .trim()
    .replace(/[^\w.\- ]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return s || fallback;
}

/**
 * Build S3 key for order docs.
 * @param {'purchase_docs'|'shipping_docs'} docFolder
 */
export function buildOrderDocKey({ brand, orderId, docFolder, fileName }) {
  const b = sanitizePathSegment(brand, 'Homelegance');
  const o = sanitizePathSegment(orderId, 'unknown');
  const folder = docFolder === 'shipping_docs' ? 'shipping_docs' : 'purchase_docs';
  const name = path.basename(String(fileName || 'document.pdf')).replace(/[^\w.\-()+ ]+/g, '_');
  return `order_downloads/${b}/${o}/${folder}/${name}`;
}

/** Public URL for a stored key / relative path (for frontend). */
export function publicUrlForKey(keyOrPath) {
  if (!keyOrPath) return null;
  if (/^https?:\/\//i.test(keyOrPath)) return keyOrPath;
  const key = String(keyOrPath).replace(/^\/+/, '');
  const base = env('GET_FILE_FROM_S3_BUCKET') || env('UPLOAD_PATH');
  if (!base) return `/${key}`;
  return `${base.replace(/\/+$/, '')}/${key}`;
}

/**
 * Upload local file or buffer to S3.
 * @returns {{ key, relativePath, url, bucket } | null}
 */
export async function uploadOrderDoc({
  brand,
  orderId,
  docFolder = 'purchase_docs',
  fileName,
  filePath = null,
  buffer = null,
  contentType = 'application/pdf',
} = {}) {
  const s3 = getClient();
  if (!s3) {
    console.warn('[S3] not configured — skip upload (set UPLOAD_PATH + AWS keys)');
    return null;
  }

  const key = buildOrderDocKey({ brand, orderId, docFolder, fileName });
  let body = buffer;
  if (!body && filePath) {
    body = fs.readFileSync(filePath);
  }
  if (!body || !body.length) {
    throw new Error('uploadOrderDoc: empty file');
  }

  await s3.send(
    new PutObjectCommand({
      Bucket: s3.__bucket,
      Key: key,
      Body: body,
      ContentType: contentType,
    })
  );

  const relativePath = `/${key}`;
  const url = publicUrlForKey(key);
  console.log('[S3] uploaded', { key, url, bytes: body.length });
  return {
    key,
    relativePath,
    url,
    bucket: s3.__bucket,
  };
}
