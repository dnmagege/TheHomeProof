import { NextResponse } from 'next/server';
import { getSupabaseAdmin, getUserFromRequest } from '@/lib/supabaseAdmin';
import OpenAI from 'openai';
import Stripe from 'stripe';
import PDFDocument from 'pdfkit';
import { randomBytes, createHash, timingSafeEqual } from 'crypto';
import { getPromotionConfig, getPromotionalCheckoutPriceId } from '@/lib/promotion';
import { getPropertyEntitlement } from '@/lib/propertyEntitlements';

export const runtime = 'nodejs';
export const maxDuration = 60;

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2022-11-15' }) : null;
const resendApiKey = process.env.RESEND_API_KEY;
const resendFromEmail = process.env.RESEND_FROM_EMAIL || 'no-reply@thehomeproof.co.uk';

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function createInvitationToken() {
  return randomBytes(32).toString('base64url');
}

function hashInvitationToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

async function sendEmailWithResend({ to, from, replyTo, subject, text, html }) {
  if (!resendApiKey) throw new Error('Resend API key not configured');
  const payload = {
    from,
    to,
    subject,
    text,
    html,
  };
  if (replyTo) payload.reply_to = replyTo;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${resendApiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const errorBody = await res.text();
    throw new Error(`Resend API error: ${res.status} ${errorBody}`);
  }
  return res.json();
}

function getAppBaseUrl() {
  const vercelUrl = process.env.VERCEL_URL;
  return process.env.NEXT_PUBLIC_BASE_URL
    || process.env.NEXT_PUBLIC_APP_URL
    || (vercelUrl ? `https://${vercelUrl}` : 'http://localhost:3000');
}

// Check if OpenAI API has funds and is accessible
let lastOpenAiHealthCheck = 0;
let lastOpenAiHealthStatus = { ok: true, message: '' };
async function checkOpenAiHealth() {
  const now = Date.now();
  // Cache health check for 5 minutes
  if (now - lastOpenAiHealthCheck < 5 * 60_000) {
    return lastOpenAiHealthStatus;
  }
  
  try {
    // Make a minimal API call to check health
    const response = await openai.models.retrieve('gpt-4o');
    lastOpenAiHealthStatus = { ok: true, message: 'OpenAI API is accessible' };
    lastOpenAiHealthCheck = now;
    return lastOpenAiHealthStatus;
  } catch (err) {
    const errorMessage = err?.message || 'Unknown error';
    let userMessage = 'AI service temporarily unavailable. Please try again later.';
    
    // Specific error messages
    if (errorMessage.includes('insufficient_quota') || errorMessage.includes('insufficient funds')) {
      userMessage = 'AI service is out of funds. Please contact support.';
    } else if (errorMessage.includes('401') || errorMessage.includes('unauthorized')) {
      userMessage = 'AI service configuration error. Please contact support.';
    } else if (errorMessage.includes('429') || errorMessage.includes('rate_limit')) {
      userMessage = 'AI service is temporarily overloaded. Please try again in a moment.';
    }
    
    lastOpenAiHealthStatus = { ok: false, message: userMessage };
    lastOpenAiHealthCheck = now;
    return lastOpenAiHealthStatus;
  }
}

function getPlanFromPriceId(priceId) {
  if (!priceId) return null;
  const promotion = getPromotionConfig();
  if ([process.env.STRIPE_PRICE_PRO_MONTHLY, process.env.NEXT_PUBLIC_STRIPE_PRICE_PRO, promotion.plans.pro.promotionalPriceId].includes(priceId)) return 'pro';
  if ([process.env.STRIPE_PRICE_BUSINESS_MONTHLY, process.env.NEXT_PUBLIC_STRIPE_PRICE_BUSINESS, promotion.plans.business.promotionalPriceId].includes(priceId)) return 'business';
  if (priceId === process.env.STRIPE_PRICE_FREE) return 'free';
  return null;
}

async function ensureStripeCustomer(admin, user) {
  const { data: existing } = await admin.from('user_subscriptions').select('stripe_customer_id').eq('user_id', user.id).maybeSingle();
  if (existing?.stripe_customer_id) return existing.stripe_customer_id;
  if (!stripe) throw new Error('Stripe not configured');
  const customer = await stripe.customers.create({
    email: user.email,
    metadata: { supabase_user_id: user.id },
  });
  await admin.from('user_subscriptions').upsert({
    user_id: user.id,
    stripe_customer_id: customer.id,
    plan_id: 'free',
    status: 'active',
  }, { onConflict: 'user_id' });
  return customer.id;
}

async function syncStripeSubscription(admin, subscription) {
  if (!subscription) return null;
  const customerId = subscription.customer;
  const stripeSubId = subscription.id;
  const priceId = subscription.items?.data?.[0]?.price?.id;
  const planId = getPlanFromPriceId(priceId) || 'free';
  const status = subscription.status || 'active';
  const currentPeriodEnd = subscription.current_period_end ? new Date(subscription.current_period_end * 1000).toISOString() : null;
  const cancelAtPeriodEnd = !!subscription.cancel_at_period_end;
  const userIdFromMetadata = subscription.metadata?.supabase_user_id;

  let userId = null;
  if (customerId) {
    const { data: byCustomer } = await admin.from('user_subscriptions').select('user_id').eq('stripe_customer_id', customerId).maybeSingle();
    userId = byCustomer?.user_id;
  }
  if (!userId && stripeSubId) {
    const { data: bySub } = await admin.from('user_subscriptions').select('user_id').eq('stripe_subscription_id', stripeSubId).maybeSingle();
    userId = bySub?.user_id;
  }
  if (!userId && userIdFromMetadata) {
    userId = userIdFromMetadata;
  }

  if (!userId) {
    console.warn('Stripe subscription sync skipped: no matching user found', { stripeSubId, customerId });
    return null;
  }

  await admin.from('user_subscriptions').upsert({
    user_id: userId,
    stripe_customer_id: customerId,
    stripe_subscription_id: stripeSubId,
    plan_id: planId,
    status,
    current_period_end: currentPeriodEnd,
    cancel_at_period_end: cancelAtPeriodEnd,
  }, { onConflict: 'user_id' });

  return userId;
}

async function resolveBillingAccount(admin, user, profile) {
  if (profile?.role === 'tenant') {
    const { data: tenancy, error } = await admin
      .from('tenancies')
      .select('landlord_id')
      .eq('tenant_id', user.id)
      .limit(1)
      .maybeSingle();
    if (!error && tenancy?.landlord_id) {
      return tenancy.landlord_id;
    }
  }
  return user.id;
}

async function getUserPropertyIds(admin, userId) {
  const { data, error } = await admin.from('properties').select('id').eq('landlord_id', userId);
  if (error) throw new Error(error.message);
  return (data || []).map((item) => item.id);
}

async function createNotification(admin, { userId, type, message, eventKey, data = {} }) {
  if (!userId) return;
  const [{ data: settings }, { data: recipient }] = await Promise.all([
    admin.from('user_settings').select('in_app_notifications,email_notifications').eq('user_id', userId).maybeSingle(),
    admin.from('profiles').select('email,name').eq('id', userId).maybeSingle(),
  ]);
  let emailStatus = null;
  let emailError = null;
  if (settings?.email_notifications !== false && resendApiKey && recipient?.email) {
    try {
      await sendEmailWithResend({
        to: recipient.email,
        from: resendFromEmail,
        subject: `HomeProof: ${type.replace(/_/g, ' ')}`,
        text: message,
        html: `<p>${message}</p><p><a href="${getAppBaseUrl()}/">Open HomeProof</a></p>`,
      });
      emailStatus = 'sent';
    } catch (error) {
      emailStatus = 'failed';
      emailError = error.message;
    }
  } else if (resendApiKey && recipient?.email && settings?.email_notifications === false) {
    emailStatus = 'disabled';
  } else if (recipient?.email) {
    emailStatus = 'not_configured';
  }
  if (settings?.in_app_notifications === false) return;
  const enhanced = await admin.from('notifications').upsert({
    user_id: userId,
    type,
    message,
    event_key: eventKey,
    data,
    email_status: emailStatus,
    email_error: emailError,
    sent_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  }, { onConflict: 'user_id,event_key' });
  if (enhanced.error) {
    const { data: existing } = await admin
      .from('notifications')
      .select('id')
      .eq('user_id', userId)
      .eq('type', type)
      .eq('message', message)
      .limit(1);
    if (!existing?.length) {
      await admin.from('notifications').insert({
        user_id: userId,
        type,
        message,
        sent_at: new Date().toISOString(),
      });
    }
  }
}

async function ensurePropertyOrTenancyAccess(admin, user, profile, propertyId, tenancyId = null) {
  if (profile?.role === 'landlord') {
    const { data: ownedProperty } = await admin.from('properties').select('id').eq('id', propertyId).eq('landlord_id', user.id).maybeSingle();
    if (!ownedProperty) throw new Error('Not authorized for this property');
  } else {
    const propertyIds = await getTenantPropertyIds(admin, user.id);
    if (!propertyIds.includes(propertyId)) throw new Error('Not authorized for this property');
  }
  if (tenancyId) {
    const { data: tenancy, error: tenancyError } = await admin.from('tenancies').select('id, property_id, building_id, scope, landlord_id, status, end_date').eq('id', tenancyId).maybeSingle();
    if (tenancyError) throw new Error(tenancyError.message);
    if (!tenancy || !(await tenancyCoversProperty(admin, tenancy, propertyId))) throw new Error('Tenancy and property do not match');
    if (profile?.role === 'landlord' && tenancy.landlord_id !== user.id) throw new Error('Not authorized for this tenancy');
    if (profile?.role === 'tenant') {
      if (!tenancyIsActive(tenancy)) throw new Error('Tenancy is no longer active');
      const { data: occupant } = await admin
        .from('tenancy_occupants')
        .select('id')
        .eq('tenancy_id', tenancyId)
        .eq('user_id', user.id)
        .maybeSingle();
      if (!occupant) throw new Error('Not authorized for this tenancy');
    }
  }
}

async function tenancyCoversProperty(admin, tenancy, propertyId) {
  if (tenancy?.property_id === propertyId) return true;
  if (tenancy?.scope !== 'building' || !tenancy.building_id) return false;
  const { data: property, error } = await admin
    .from('properties')
    .select('id,building_id,landlord_id')
    .eq('id', propertyId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return property?.building_id === tenancy.building_id
    && property.landlord_id === tenancy.landlord_id;
}

async function getTenantPropertyIds(admin, userId) {
  const { data: occupancy } = await admin
    .from('tenancy_occupants')
    .select('tenancy_id')
    .eq('user_id', userId);
  const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
  if (tenancyIds.length === 0) return [];
  const { data: tenancies } = await admin
    .from('tenancies')
    .select('property_id,building_id,landlord_id,scope,status,end_date')
    .in('id', tenancyIds);
  const activeTenancies = (tenancies || []).filter(tenancyIsActive);
  const directPropertyIds = [...new Set(activeTenancies.map((item) => item.property_id).filter(Boolean))];
  const { data: directProperties } = directPropertyIds.length
    ? await admin.from('properties').select('id').in('id', directPropertyIds).is('archived_at', null)
    : { data: [] };
  const propertyIds = (directProperties || []).map((property) => property.id);
  const buildingLandlords = new Map(activeTenancies
    .filter((item) => item.scope === 'building' && item.building_id)
    .map((item) => [item.building_id, item.landlord_id]));
  if (buildingLandlords.size > 0) {
    const { data: buildingProperties } = await admin
      .from('properties')
      .select('id,building_id,landlord_id')
      .in('building_id', [...buildingLandlords.keys()])
      .is('archived_at', null);
    propertyIds.push(...(buildingProperties || [])
      .filter((property) => buildingLandlords.get(property.building_id) === property.landlord_id)
      .map((property) => property.id));
  }
  return [...new Set(propertyIds)];
}

function tenancyIsActive(tenancy) {
  if (!tenancy || tenancy.status !== 'active') return false;
  const today = new Date().toISOString().slice(0, 10);
  if (tenancy.end_date != null && (typeof tenancy.end_date !== 'string' || tenancy.end_date < today)) return false;
  return true;
}

function parseSupabaseStorageReference(defaultBucket, reference) {
  if (typeof reference !== 'string' || !reference.trim()) {
    throw new Error('Storage reference is empty or invalid');
  }
  const allowedBuckets = new Set([
    'contracts', 'documents', 'inspections', 'issues', 'maintenance',
    'property_photos', 'property-photos', 'property-evidence', 'receipts',
  ]);
  let bucket = defaultBucket;
  let objectPath = reference;
  if (/^https?:\/\//i.test(reference)) {
    const url = new URL(reference);
    const supabaseHost = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL).host;
    if (url.host !== supabaseHost) throw new Error('External photo URLs are not accepted as private evidence');
    const marker = '/storage/v1/object/';
    const markerIndex = url.pathname.indexOf(marker);
    if (markerIndex < 0) throw new Error('Storage URL has an unsupported format');
    const parts = url.pathname.slice(markerIndex + marker.length).split('/');
    if (!['public', 'sign', 'authenticated'].includes(parts[0]) || !parts[1] || !parts[2]) {
      throw new Error('Storage URL has an unsupported format');
    }
    bucket = decodeURIComponent(parts[1]);
    objectPath = decodeURIComponent(parts.slice(2).join('/'));
  }
  if (!allowedBuckets.has(bucket) || !objectPath || objectPath.split('/').some((part) => part === '..')) {
    throw new Error('Storage reference is invalid');
  }
  return { bucket, objectPath };
}

async function createAuthorizedStorageUrl(admin, defaultBucket, reference, expiresIn = 300, allowedOwnerIds = null) {
  const { bucket, objectPath } = parseSupabaseStorageReference(defaultBucket, reference);
  if (bucket !== defaultBucket) {
    throw new Error(`Storage reference must belong to the ${defaultBucket} bucket`);
  }
  if (allowedOwnerIds) {
    const owners = Array.isArray(allowedOwnerIds) ? allowedOwnerIds : [allowedOwnerIds];
    if (!owners.includes(objectPath.split('/')[0])) {
      throw new Error('Storage reference is not owned by an authorized account');
    }
  }
  const { data, error } = await admin.storage.from(bucket).createSignedUrl(objectPath, expiresIn);
  if (error || !data?.signedUrl) {
    throw new Error(`Unable to create secure file access: ${error?.message || 'missing signed URL'}`);
  }
  return data.signedUrl;
}

async function signStorageReferences(admin, defaultBucket, references, expiresIn = 900, allowedOwnerIds = null) {
  if (references == null) return [];
  if (!Array.isArray(references)) throw new Error('Storage references are invalid');
  return Promise.all(references.map((reference) => createAuthorizedStorageUrl(admin, defaultBucket, reference, expiresIn, allowedOwnerIds)));
}

function validateOwnedStorageReferences(userId, expectedBucket, references) {
  if (!Array.isArray(references)) throw new Error('File references must be an array');
  return references.map((reference) => {
    const parsed = parseSupabaseStorageReference(expectedBucket, reference);
    if (parsed.bucket !== expectedBucket || parsed.objectPath.split('/')[0] !== userId) {
      throw new Error('Files must be uploaded by your account to the correct private bucket');
    }
    return parsed.objectPath;
  });
}

async function signPropertyPhotos(admin, property) {
  const photoPaths = property.photo_urls == null ? [] : property.photo_urls;
  if (!Array.isArray(photoPaths)) throw new Error('Property photo references are invalid');
  return {
    ...property,
    photo_paths: photoPaths,
    photo_urls: await signStorageReferences(admin, 'property-photos', photoPaths, 900, property.landlord_id),
  };
}

async function createPdfReceiptBuffer({ receipt, payment, landlord, tenant }) {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.on('end', () => undefined);

  doc.fontSize(20).text('HomeProof Payment Receipt', { align: 'center' });
  doc.moveDown();
  doc.fontSize(12).text(`Receipt ID: ${receipt.id}`);
  doc.text(`Payment ID: ${payment.id}`);
  doc.text(`Date: ${receipt.date}`);
  doc.text(`Amount: £${Number(receipt.amount).toFixed(2)}`);
  doc.text(`Issued by: ${landlord?.name || landlord?.email || 'Landlord'}`);
  doc.text(`Recipient: ${tenant?.name || tenant?.email || 'Tenant'}`);
  doc.moveDown();
  if (payment.reference) {
    doc.text(`Payment reference: ${payment.reference}`);
  }
  if (payment.proof_text) {
    doc.moveDown();
    doc.text('Proof details:', { underline: true });
    doc.text(payment.proof_text, { width: 500 });
  }
  doc.moveDown();
  doc.text('Thank you for using HomeProof. This receipt is a record of the approved payment.', { width: 500 });
  doc.end();

  await new Promise((resolve) => doc.on('finish', resolve));
  return Buffer.concat(chunks);
}

async function createAgreementPdfBuffer({ contract, tenancy, landlordName, tenantName }) {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.fontSize(20).text('Tenancy Agreement', { align: 'center' });
  doc.moveDown();
  doc.fontSize(11).text(`Agreement ID: ${contract.id}`);
  doc.text(`Tenancy ID: ${contract.tenancy_id}`);
  doc.text(`Version: ${contract.version || 1}`);
  doc.text(`Status: ${contract.status}`);
  doc.text(`Landlord: ${landlordName || 'Not provided'}`);
  doc.text(`Tenant: ${tenantName || 'Not provided'}`);
  doc.moveDown();
  doc.fontSize(10).text(String(contract.draft_text || contract.raw_text || ''), { width: 495 });
  doc.moveDown();
  doc.text(`Tenant signed: ${contract.tenant_signed_at || 'Not signed'}`);
  if (contract.tenant_signature_name) doc.text(`Typed tenant signature: ${contract.tenant_signature_name}`);
  doc.text(`Landlord countersigned: ${contract.landlord_countersigned_at || 'Not countersigned'}`);
  if (contract.landlord_signature_name) doc.text(`Typed landlord signature: ${contract.landlord_signature_name}`);
  doc.end();
  await new Promise((resolve) => doc.on('finish', resolve));
  return Buffer.concat(chunks);
}

async function extractPaymentProof(text) {
  if (!text || !text.trim()) return null;
  try {
    const resp = await openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        {
          role: 'system',
          content: 'You are a payments extraction assistant. Extract amount, date, and payment reference from the text into strict JSON.',
        },
        {
          role: 'user',
          content: `Extract payment data from the following text and return exact JSON: {"amount": <number>, "date": "YYYY-MM-DD", "reference": "..."}

${text}`,
        },
      ],
      response_format: { type: 'json_object' },
      max_tokens: 300,
    });
    return JSON.parse(resp.choices[0].message.content);
  } catch (err) {
    console.warn('Payment extraction failed', err);
    return null;
  }
}

const FREE_PLAN_INFO = {
  id: 'free',
  name: 'Free',
  max_properties: 1,
  max_ai_runs_per_month: 10,
};

function hasMonthChanged(lastResetAt) {
  if (!lastResetAt) return true;
  const reset = new Date(lastResetAt);
  const now = new Date();
  return reset.getUTCFullYear() !== now.getUTCFullYear() || reset.getUTCMonth() !== now.getUTCMonth();
}

async function getUserSubscriptionDetails(admin, userId) {
  const { data: sub, error: subError } = await admin.from('user_subscriptions').select('*').eq('user_id', userId).maybeSingle();
  if (subError) throw new Error(subError.message || 'Failed to load subscription');

  if (!sub) {
    const now = new Date().toISOString();
    const { error: insertError } = await admin.from('user_subscriptions').insert({
      user_id: userId,
      plan_id: 'free',
      status: 'active',
      ai_runs_used_this_month: 0,
      ai_runs_reset_at: now,
    });
    if (insertError) throw new Error(insertError.message || 'Failed to initialize subscription');
    return { ...FREE_PLAN_INFO, plan_id: 'free', status: 'active', ai_runs_used_this_month: 0, ai_runs_reset_at: now };
  }

  const planId = sub.plan_id || 'free';
  const { data: plan, error: planError } = await admin.from('subscription_plans').select('*').eq('id', planId).maybeSingle();
  if (planError) throw new Error(planError.message || 'Failed to load plan');

  const normalizedPlan = plan || FREE_PLAN_INFO;
  let usage = sub.ai_runs_used_this_month || 0;
  let resetAt = sub.ai_runs_reset_at || new Date().toISOString();

  if (hasMonthChanged(resetAt)) {
    const now = new Date().toISOString();
    const { error: resetError } = await admin.from('user_subscriptions').update({ ai_runs_used_this_month: 0, ai_runs_reset_at: now }).eq('user_id', userId);
    if (resetError) throw new Error(resetError.message || 'Failed to reset AI usage');
    usage = 0;
    resetAt = now;
  }

  const isExpired = sub.current_period_end ? new Date(sub.current_period_end) < new Date() : false;
  const hasActiveStatus = ['active', 'trialing'].includes(sub.status);
  const effectivePlan = hasActiveStatus && !isExpired ? normalizedPlan : FREE_PLAN_INFO;

  return {
    plan: effectivePlan,
    plan_id: planId,
    status: sub.status || 'active',
    effective_plan: effectivePlan,
    stripe_customer_id: sub.stripe_customer_id,
    stripe_subscription_id: sub.stripe_subscription_id,
    current_period_end: sub.current_period_end,
    cancel_at_period_end: sub.cancel_at_period_end,
    ai_runs_used_this_month: usage,
    ai_runs_reset_at: resetAt,
  };
}

async function ensurePropertyCreationAllowed(admin, userId) {
  const subDetails = await getUserSubscriptionDetails(admin, userId);
  const entitlement = getPropertyEntitlement(subDetails.plan.id || subDetails.plan.plan || subDetails.effective_plan);
  if (!entitlement.enabled || entitlement.unlimited) return;

  const { count, error: countError } = await admin
    .from('properties')
    .select('id', { count: 'exact', head: true })
    .eq('landlord_id', userId);
  if (countError) throw new Error(countError.message || 'Failed to count properties');
  if (typeof count === 'number' && typeof entitlement.allowance === 'number' && count >= entitlement.allowance) {
    throw new Error(`Plan limit reached: ${entitlement.allowance} properties. Upgrade your plan to add more.`);
  }
}

async function chargeAiRun(admin, user, profile, amount = 1) {
  const billingUserId = await resolveBillingAccount(admin, user, profile);
  const subDetails = await getUserSubscriptionDetails(admin, billingUserId);
  const maxRuns = subDetails.plan.max_ai_runs_per_month;
  if (typeof maxRuns === 'number') {
    if (subDetails.ai_runs_used_this_month + amount > maxRuns) {
      throw new Error(`AI usage limit exceeded. ${maxRuns} runs per month allowed on this plan.`);
    }
  }

  const updatedUsage = (subDetails.ai_runs_used_this_month || 0) + amount;
  const { error } = await admin.from('user_subscriptions').update({ ai_runs_used_this_month: updatedUsage }).eq('user_id', billingUserId);
  if (error) throw new Error(error.message || 'Failed to update AI usage');
}

async function ensureAiRunAllowed(admin, user, profile) {
  const billingUserId = await resolveBillingAccount(admin, user, profile);
  await getUserSubscriptionDetails(admin, billingUserId);
}

// ---------------- RATE LIMITER (in-memory sliding window) ----------------
const RATE_BUCKETS = new Map();
function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const arr = (RATE_BUCKETS.get(key) || []).filter(t => now - t < windowMs);
  if (arr.length >= limit) return { allowed: false, retryAfter: Math.ceil((windowMs - (now - arr[0])) / 1000) };
  arr.push(now);
  RATE_BUCKETS.set(key, arr);
  // Periodic cleanup
  if (RATE_BUCKETS.size > 5000) {
    for (const [k, v] of RATE_BUCKETS) {
      const filtered = v.filter(t => now - t < windowMs);
      if (filtered.length === 0) RATE_BUCKETS.delete(k);
      else RATE_BUCKETS.set(k, filtered);
    }
  }
  return { allowed: true };
}

function getClientIp(request) {
  return request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown';
}

function corsHeaders(res) {
  res.headers.set('Access-Control-Allow-Origin', '*');
  res.headers.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, OPTIONS');
  res.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  return res;
}

function json(data, status = 200) {
  return corsHeaders(NextResponse.json(data, { status }));
}

export async function OPTIONS() {
  return corsHeaders(new NextResponse(null, { status: 200 }));
}

// ---------------- AI HELPERS ----------------

async function aiInventoryFromPhotos(photoUrls) {
  const content = [
    {
      type: 'text',
      text: `You are a professional UK property inventory clerk. Record only details clearly visible in the property photos. Do not infer hidden conditions, ownership, age, cause, liability, or damage. If a detail is uncertain or not visible, say so and use "unknown" rather than guessing. These observations are an AI-generated draft for human review, not verified evidence or a legal assessment.
Return STRICT JSON with this shape:
{
  "rooms": [
    {
      "name": "Living Room",
      "items": [
        {"item": "Sofa", "quantity": 1, "condition": "good", "notes": "Minor wear on left arm"}
      ],
      "walls_condition": "good",
      "floor_condition": "good",
      "overall_notes": "..."
    }
  ],
  "summary": "Describe only visible features and clearly observed conditions..."
}
Conditions must be one of: "excellent", "good", "fair", "poor", "damaged", "unknown".`,
    },
    ...photoUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];

  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content }],
    response_format: { type: 'json_object' },
    max_tokens: 3000,
  });
  return JSON.parse(resp.choices[0].message.content);
}

async function aiContractParse(rawText) {
  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [
      {
        role: 'system',
        content: 'You are a UK tenancy law expert. Extract structured info from tenancy agreements.',
      },
      {
        role: 'user',
        content: `Read the tenancy agreement below and return STRICT JSON:
{
  "tenant_rights": ["..."],
  "tenant_obligations": ["..."],
  "landlord_rights": ["..."],
  "landlord_obligations": ["..."],
  "notice_periods": {"tenant_to_landlord": "...", "landlord_to_tenant": "..."},
  "rent": {"amount": "...", "frequency": "...", "due_day": "..."},
  "deposit": {"amount": "...", "protection_scheme": "..."},
  "key_dates": [{"event": "...", "date": "..."}],
  "red_flags": ["unusual or potentially unfair clauses"],
  "plain_english_summary": "2-3 paragraph summary"
}

CONTRACT TEXT:
${rawText.slice(0, 30000)}`,
      },
    ],
    response_format: { type: 'json_object' },
    max_tokens: 3000,
  });
  return JSON.parse(resp.choices[0].message.content);
}

async function aiContractGenerate(tenancy, extraDetails) {
  const property = tenancy.property || {};
  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [
      {
        role: 'system',
        content: 'You are a UK tenancy contract specialist. Create a fair, compliant draft tenancy agreement and return a strict JSON object with the draft text and contract metadata.',
      },
      {
        role: 'user',
        content: `Create a tenancy agreement draft for this tenancy using the details below. Return STRICT JSON:
{
  "draft_text": "...",
  "tenant_name": "...",
  "landlord_name": "...",
  "rent_details": {"amount": "...", "frequency": "...", "due_day": "..."},
  "deposit_details": {"amount": "...", "protection_scheme": "..."},
  "term_dates": {"start_date": "...", "end_date": "..."},
  "key_clauses": ["..."],
  "notices": "..."
}

Tenancy details:
${JSON.stringify({
          property_address: property.address_line1,
          property_city: property.city,
          property_postcode: property.postcode,
          property_country: property.country,
          tenant_email: tenancy.tenant_email,
          tenant_id: tenancy.tenant_id,
          rent_amount: tenancy.rent_amount,
          rent_frequency: tenancy.rent_frequency,
          start_date: tenancy.start_date,
          end_date: tenancy.end_date,
          extra_details: extraDetails || 'none',
        }, null, 2)}`,
      },
    ],
    response_format: { type: 'json_object' },
    max_tokens: 3000,
  });
  return JSON.parse(resp.choices[0].message.content);
}

async function aiExtractDocumentMetadata(documentType, rawText) {
  if (!rawText || !rawText.trim()) return {};
  const typePrompt = documentType === 'income_proof'
    ? 'Extract employer name, annual income, payment period, date, and any verification details.'
    : documentType === 'id_card'
      ? 'Extract full name, date of birth, ID number, expiry date, address, and issuing authority.'
      : 'Extract key metadata for this document and return it as a JSON object.';

  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [
      { role: 'system', content: 'You are a document metadata extraction assistant. Return strict JSON and nothing else.' },
      { role: 'user', content: `Document type: ${documentType || 'generic'}\n${typePrompt}\n\n${rawText}` },
    ],
    response_format: { type: 'json_object' },
    max_tokens: 800,
  });
  return JSON.parse(resp.choices[0].message.content);
}

async function aiCompareInspection(beforeUrls, afterUrls) {
  const content = [
    {
      type: 'text',
      text: `You are a property inspector comparing BEFORE (move-in) and AFTER (move-out) photos.
Identify NEW damage, missing items, and changes in condition.
Return STRICT JSON:
{
  "damages": [
    {"location": "Kitchen wall", "type": "scratch", "severity": "minor|moderate|severe", "estimated_cost_gbp": 50, "evidence": "Photo description"}
  ],
  "missing_items": ["..."],
  "fair_wear_and_tear": ["..."],
  "overall_assessment": "...",
  "total_estimated_deduction_gbp": 0,
  "recommendation": "Suggested deposit deduction explanation"
}
The first ${beforeUrls.length} images are BEFORE; the rest are AFTER.`,
    },
    ...beforeUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
    ...afterUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];

  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content }],
    response_format: { type: 'json_object' },
    max_tokens: 2500,
  });
  return JSON.parse(resp.choices[0].message.content);
}

async function aiDraftIssueMessage(title, description, photoUrls = []) {
  const content = [
    {
      type: 'text',
      text: `You are helping a tenant draft a professional repair request email to their landlord.
Issue title: ${title}
Tenant description: ${description}

Return STRICT JSON:
{
  "classification": "plumbing|electrical|heating|structural|appliance|safety|other",
  "urgency": "emergency|high|medium|low",
  "subject": "Email subject line",
  "body": "Polite, clear email body (3-5 sentences) referencing tenancy rights where relevant",
  "suggested_response_window_days": 7
}`,
    },
    ...photoUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];

  const resp = await openai.chat.completions.create({
    model: 'gpt-4o',
    messages: [{ role: 'user', content }],
    response_format: { type: 'json_object' },
    max_tokens: 1200,
  });
  return JSON.parse(resp.choices[0].message.content);
}

// ---------------- ROUTER ----------------

async function handle(request, { params }) {
  const path = (params?.path || []).join('/');
  const method = request.method;
  const ip = getClientIp(request);

  // Per-IP global rate limit: 120 req / minute
  const globalRl = rateLimit(`ip:${ip}`, 120, 60_000);
  if (!globalRl.allowed) return json({ error: 'Too many requests', retry_after: globalRl.retryAfter }, 429);

  // Stricter limits for auth + AI
  if (path === 'auth/signup' && method === 'POST') {
    const r = rateLimit(`signup:${ip}`, 10, 3600_000);
    if (!r.allowed) return json({ error: 'Signup rate limit exceeded' }, 429);
  }
  if ((path.startsWith('inventories/generate') || path.startsWith('inspections/compare') || path.startsWith('contracts/') || path.startsWith('rent/') || path.startsWith('chat') || path.startsWith('disputes/build')) && method === 'POST') {
    const r = rateLimit(`ai:${ip}`, 30, 60_000);
    if (!r.allowed) return json({ error: 'AI rate limit: 30 per minute. Try again shortly.' }, 429);
  }

  try {
    // Public: Stripe webhook
    if (path === 'stripe/webhook' && method === 'POST') {
      if (!stripe || !process.env.STRIPE_WEBHOOK_SECRET) return json({ error: 'Stripe webhook not configured' }, 500);
      const payload = await request.text();
      const signature = request.headers.get('stripe-signature') || '';
      let event;
      try {
        event = stripe.webhooks.constructEvent(payload, signature, process.env.STRIPE_WEBHOOK_SECRET);
      } catch (err) {
        return json({ error: 'Webhook signature verification failed: ' + (err.message || err) }, 400);
      }
      const admin = getSupabaseAdmin();
      if (event.type === 'checkout.session.completed') {
        const session = event.data.object;
        if (session.subscription) {
          const subscription = await stripe.subscriptions.retrieve(session.subscription, { expand: ['items.data.price'] });
          await syncStripeSubscription(admin, subscription);
        }
      }
      if (event.type.startsWith('customer.subscription.')) {
        const subscription = event.data.object;
        await syncStripeSubscription(admin, subscription);
      }
      if (event.type === 'invoice.paid') {
        const invoice = event.data.object;
        if (invoice.subscription) {
          const subscription = await stripe.subscriptions.retrieve(invoice.subscription, { expand: ['items.data.price'] });
          await syncStripeSubscription(admin, subscription);
        }
      }
      return json({ received: true });
    }

    // Public: promotion and pricing configuration
    if (path === 'pricing/promotion' && method === 'GET') {
      return json({ promotion: getPromotionConfig() });
    }

    // Public: health check
    if (path === '' || path === 'root') {
      return json({ message: 'AI Tenancy Manager API ready', timestamp: new Date().toISOString() });
    }

    if (path === 'cron/expire-room-assignments' && method === 'GET') {
      const cronSecret = process.env.CRON_SECRET;
      if (!cronSecret) return json({ error: 'Scheduled expiry is not configured' }, 503);

      const authorization = request.headers.get('authorization') || '';
      const expectedAuthorization = `Bearer ${cronSecret}`;
      const authorizationBuffer = Buffer.from(authorization);
      const expectedBuffer = Buffer.from(expectedAuthorization);
      const isAuthorized = authorizationBuffer.length === expectedBuffer.length
        && timingSafeEqual(authorizationBuffer, expectedBuffer);
      if (!isAuthorized) return json({ error: 'Unauthorized' }, 401);

      const dryRun = new URL(request.url).searchParams.get('dry_run') === 'true';
      if (process.env.VERCEL_ENV !== 'production' && !dryRun) {
        return json({ error: 'Preview and local expiry requests must use dry_run=true' }, 403);
      }

      const { data: expiryResult, error } = await getSupabaseAdmin()
        .rpc('expire_overdue_room_assignments', { p_dry_run: dryRun });
      if (error) {
        console.error('Scheduled room assignment expiry failed', error);
        return json({ error: 'Could not expire overdue room assignments' }, 500);
      }

      return json(expiryResult);
    }

    // Public invitation preview: disclose only email/status, never property information.
    if (path === 'invitations/validate' && method === 'POST') {
      const body = await request.json();
      const token = String(body.token || '').trim();
      if (!token) return json({ error: 'Invitation token required' }, 400);
      const { data: invitation } = await getSupabaseAdmin()
        .from('tenancy_invitations')
        .select('id, tenancy_id, occupant_id, email, status, expires_at, created_by')
        .eq('token_hash', hashInvitationToken(token))
        .maybeSingle();
      if (!invitation) return json({ error: 'Invitation is invalid' }, 404);
      if (invitation.status !== 'pending' || new Date(invitation.expires_at) <= new Date()) {
        return json({ valid: false, status: invitation.status === 'pending' ? 'expired' : invitation.status }, 410);
      }
      const { data: tenancy, error: tenancyError } = await getSupabaseAdmin()
        .from('tenancies')
        .select('id, landlord_id, status, end_date')
        .eq('id', invitation.tenancy_id)
        .maybeSingle();
      const { data: occupant, error: occupantError } = await getSupabaseAdmin()
        .from('tenancy_occupants')
        .select('id, tenancy_id, email, user_id')
        .eq('id', invitation.occupant_id)
        .maybeSingle();
      if (tenancyError || occupantError) return json({ error: tenancyError?.message || occupantError?.message }, 500);
      if (!tenancy || tenancy.landlord_id !== invitation.created_by || !tenancyIsActive(tenancy)
        || !occupant || occupant.tenancy_id !== tenancy.id
        || normalizeEmail(occupant.email) !== normalizeEmail(invitation.email)) {
        return json({ valid: false, status: 'invalid' }, 410);
      }
      return json({ valid: true, email: invitation.email, status: invitation.status });
    }

    // Public: signup (auto-confirms email for smooth MVP UX)
    if (path === 'auth/signup' && method === 'POST') {
      const body = await request.json();
      const email = normalizeEmail(body?.email);
      const { password, name, inviteToken } = body;
      if (!email || !password) return json({ error: 'email and password required' }, 400);
      const admin = getSupabaseAdmin();
      let invitation = null;
      if (inviteToken) {
        const { data: validInvitation } = await admin
          .from('tenancy_invitations')
          .select('id, tenancy_id, occupant_id, email, status, expires_at, created_by')
          .eq('token_hash', hashInvitationToken(inviteToken))
          .maybeSingle();
        if (!validInvitation || validInvitation.status !== 'pending' || new Date(validInvitation.expires_at) <= new Date()) {
          return json({ error: 'Invitation is invalid or has expired' }, 400);
        }
        if (normalizeEmail(validInvitation.email) !== email) {
          return json({ error: 'Signup email must match the invitation' }, 403);
        }
        const [{ data: tenancy, error: tenancyError }, { data: occupant, error: occupantError }] = await Promise.all([
          admin.from('tenancies').select('id,landlord_id,status,end_date').eq('id', validInvitation.tenancy_id).maybeSingle(),
          admin.from('tenancy_occupants').select('id,tenancy_id,email,user_id').eq('id', validInvitation.occupant_id).maybeSingle(),
        ]);
        if (tenancyError || occupantError) return json({ error: tenancyError?.message || occupantError?.message }, 500);
        if (!tenancy || tenancy.landlord_id !== validInvitation.created_by || !tenancyIsActive(tenancy)
          || !occupant || occupant.tenancy_id !== tenancy.id
          || normalizeEmail(occupant.email) !== email) {
          return json({ error: 'Invitation is not valid for an active tenancy' }, 410);
        }
        invitation = validInvitation;
      }
      const role = invitation ? 'tenant' : 'landlord';
      const { data, error } = await admin.auth.admin.createUser({
        email,
        password,
        email_confirm: true,
        user_metadata: { name: name || '', role: role || 'tenant' },
      });
      if (error) return json({ error: 'Signup failed. Email may already be registered.' }, 400);
      const { error: profileError } = await admin.from('profiles').upsert({
        id: data.user.id,
        email,
        name: name || '',
        role,
      }, { onConflict: 'id' });
      if (profileError) {
        await admin.auth.admin.deleteUser(data.user.id);
        console.error('Profile creation failed during signup', profileError);
        return json({ error: 'Signup failed. Please try again.' }, 500);
      }
      return json({ user: data.user });
    }

    if (path === 'auth/recover' && method === 'POST') {
      const body = await request.json();
      const email = (body?.email || '').trim().toLowerCase();
      if (!email) return json({ error: 'email required' }, 400);
      // Rate limit: 3 recovery attempts per hour per email
      const r = rateLimit(`recover:${email}`, 3, 3600_000);
      if (!r.allowed) return json({ error: 'Too many recovery attempts. Please try again later.' }, 429);

      const resetUrl = process.env.NEXT_PUBLIC_RESET_PASSWORD_URL || `${getAppBaseUrl()}/reset-password`;
      const admin = getSupabaseAdmin();

      console.log('[RECOVERY] Password recovery requested');

      let actionLink;
      try {
        const result = await admin.auth.admin.generateLink({ type: 'recovery', email, redirectTo: resetUrl });
        if (result.error) {
          console.error('[RECOVERY] Supabase generateLink error', result.error);
          throw new Error(result.error.message || 'Failed to generate recovery link');
        }
        let generatedLink = result.data?.properties?.action_link || result.data?.action_link;
        
        // Fix: Manually reconstruct the URL with proper URL encoding of redirect_to
        if (generatedLink) {
          const url = new URL(generatedLink);
          
          // Extract the token
          const token = url.searchParams.get('token');
          const type = url.searchParams.get('type');
          
          if (token) {
            // Manually construct the recovery link with the full reset URL properly encoded
            const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
            const encodedRedirectTo = encodeURIComponent(resetUrl);
            actionLink = `${supabaseUrl}/auth/v1/verify?token=${token}&type=${type}&redirect_to=${encodedRedirectTo}`;
            console.log('[RECOVERY] Reconstructed actionLink with proper URL encoding:', actionLink);
            
            const newUrl = new URL(actionLink);
            console.log('[RECOVERY] Corrected redirect_to param:', newUrl.searchParams.get('redirect_to'));
          } else {
            actionLink = generatedLink;
          }
        }
      } catch (err) {
        console.error('[RECOVERY] generateLink failed', err);
        actionLink = null;
      }

      if (actionLink && resendApiKey) {
        try {
          console.log('[RECOVERY] Sending email via Resend...');
          await sendEmailWithResend({
            to: email,
            from: resendFromEmail,
            subject: 'HomeProof password reset',
            text: `Reset your HomeProof password by clicking this link: ${actionLink}`,
            html: `<p>Reset your HomeProof password by clicking the link below:</p><p><a href="${actionLink}">Reset password</a></p>`,
          });
          console.log('[RECOVERY] Email sent successfully via Resend');
          return json({ success: true, source: 'resend' });
        } catch (err) {
          console.error('[RECOVERY] Resend send failed, attempting Supabase fallback:', err.message);
        }
      } else {
        console.log('[RECOVERY] actionLink missing or no Resend API key, using Supabase fallback');
      }

      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!supabaseUrl || !serviceKey) {
          return json({ error: 'Email recovery service is not fully configured' }, 500);
        }
        console.log('[RECOVERY] Using Supabase /auth/v1/recover fallback endpoint');
        console.log('[RECOVERY] redirect_to being sent to Supabase:', resetUrl);
        const response = await fetch(`${supabaseUrl}/auth/v1/recover`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${serviceKey}`,
            apikey: serviceKey,
          },
          body: JSON.stringify({ email, redirect_to: resetUrl }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          const err = data?.error || data?.msg || data?.message || 'Supabase recovery failed';
          console.error('[RECOVERY] Supabase recovery endpoint failed:', err);
          return json({ error: err }, response.status);
        }
        console.log('[RECOVERY] Email sent successfully via Supabase fallback');
        return json({ success: true, source: 'supabase' });
      } catch (err) {
        console.error('[RECOVERY] Supabase recover request failed:', err);
        return json({ error: err?.message || 'Recovery email failed' }, 500);
      }
    }

    // All other endpoints require auth
    const auth = await getUserFromRequest(request);
    if (auth.error) return json({ error: auth.error }, auth.status);
    const { user, profile, admin } = auth;

    // ===== STRIPE: create checkout session =====
    if (path === 'stripe/create-checkout-session' && method === 'POST') {
      if (!stripe) return json({ error: 'Stripe not configured' }, 500);
      const body = await request.json();
      const price_id = body.price_id || body.priceId;
      if (!price_id) return json({ error: 'price_id required' }, 400);
      const promotion = getPromotionConfig();
      const plan = getPlanFromPriceId(price_id);
      if (!['pro', 'business'].includes(plan)) return json({ error: 'Invalid price_id' }, 400);
      const checkoutPriceId = getPromotionalCheckoutPriceId(plan);
      if (!checkoutPriceId) return json({ error: 'No checkout price configured for this plan' }, 500);
      const customerId = await ensureStripeCustomer(admin, user);
      const baseUrl = getAppBaseUrl();
      const session = await stripe.checkout.sessions.create({
        customer: customerId,
        payment_method_types: ['card'],
        mode: 'subscription',
        line_items: [{ price: checkoutPriceId, quantity: 1 }],
        success_url: `${baseUrl}/?checkout=success`,
        cancel_url: `${baseUrl}/?checkout=cancel`,
        subscription_data: {
          metadata: {
            supabase_user_id: user.id,
            plan,
            promotion_enabled: promotion.plans[plan].enabled ? 'true' : 'false',
            promotion_discount_percent: promotion.plans[plan].enabled ? String(promotion.discountPercent) : '0',
            standard_price_id: promotion.plans[plan].standardPriceId || '',
            checkout_price_id: checkoutPriceId,
          },
        },
      });
      return json({ sessionId: session.id, url: session.url });
    }

    if (path === 'stripe/customer-portal' && method === 'POST') {
      if (!stripe) return json({ error: 'Stripe not configured' }, 500);
      const { data: subscription } = await admin.from('user_subscriptions').select('stripe_customer_id').eq('user_id', user.id).maybeSingle();
      if (!subscription?.stripe_customer_id) return json({ error: 'No Stripe customer found for user' }, 404);
      const baseUrl = getAppBaseUrl();
      const portal = await stripe.billingPortal.sessions.create({
        customer: subscription.stripe_customer_id,
        return_url: `${baseUrl}/settings`,
      });
      return json({ url: portal.url });
    }

    // ===== PROFILE =====
    if (path === 'notifications' && method === 'GET') {
      const { data, error } = await admin
        .from('notifications')
        .select('*')
        .eq('user_id', user.id)
        .order('sent_at', { ascending: false })
        .limit(100);
      if (error) return json({ error: error.message }, 500);
      return json({ notifications: data || [] });
    }

    const notificationMatch = path.match(/^notifications\/([^/]+)$/);
    if (notificationMatch && method === 'PATCH') {
      const notificationId = notificationMatch[1];
      const body = await request.json();
      const updates = {};
      if (body.read === true) updates.read_at = new Date().toISOString();
      if (body.read === false) updates.read_at = null;
      updates.updated_at = new Date().toISOString();
      const { data, error } = await admin
        .from('notifications')
        .update(updates)
        .eq('id', notificationId)
        .eq('user_id', user.id)
        .select()
        .single();
      if (error) return json({ error: 'Notification not found or not authorized' }, 404);
      return json({ notification: data });
    }

    if (path === 'rent/ledger' && method === 'GET') {
      const url = new URL(request.url);
      const tenancyId = url.searchParams.get('tenancy_id');
      let tenancyQuery = admin.from('tenancies').select('*');
      if (tenancyId) tenancyQuery = tenancyQuery.eq('id', tenancyId);
      if (profile?.role === 'landlord') tenancyQuery = tenancyQuery.eq('landlord_id', user.id);
      else {
        const { data: occupancy } = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (tenancyIds.length === 0) return json({ ledger: [] });
        tenancyQuery = tenancyQuery
          .in('id', tenancyIds)
          .eq('status', 'active')
          .or(`end_date.is.null,end_date.gte.${new Date().toISOString().slice(0, 10)}`);
      }
      const { data: tenancies, error: tenancyError } = await tenancyQuery;
      if (tenancyError) return json({ error: tenancyError.message }, 500);

      const rows = [];
      for (const tenancy of tenancies || []) {
        const { data: payments } = await admin
          .from('payments')
          .select('*')
          .eq('tenancy_id', tenancy.id)
          .order('payment_date', { ascending: false });
        const recorded = (payments || []).filter((payment) => payment.status !== 'rejected');
        const confirmed = recorded.filter((payment) => payment.status === 'approved');
        const expected = Number(tenancy.rent_amount || 0);
        const totalConfirmed = confirmed.reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
        const balance = Math.max(0, expected - totalConfirmed);
        const startDate = tenancy.start_date ? new Date(`${tenancy.start_date}T00:00:00`) : null;
        const endDate = tenancy.end_date ? new Date(`${tenancy.end_date}T00:00:00`) : null;
        const today = new Date();
        const periodStart = startDate && startDate > new Date(today.getFullYear(), today.getMonth(), 1)
          ? new Date(today.getFullYear(), today.getMonth(), 1)
          : new Date(today.getFullYear(), today.getMonth(), 1);
        const periodKeys = [];
        const cursor = new Date(periodStart);
        cursor.setDate(1);
        for (let index = 0; index < 24 && cursor <= today; index += 1) {
          if (!startDate || cursor >= new Date(startDate.getFullYear(), startDate.getMonth(), 1)) {
            if (!endDate || cursor <= new Date(endDate.getFullYear(), endDate.getMonth(), 1)) {
              periodKeys.push(`${cursor.getFullYear()}-${String(cursor.getMonth() + 1).padStart(2, '0')}-01`);
            }
          }
          cursor.setMonth(cursor.getMonth() - 1);
        }
        const periodRows = periodKeys.map((period) => {
          const periodPayments = confirmed.filter((payment) => {
            const paymentDate = payment.rent_period || payment.payment_date;
            return paymentDate && String(paymentDate).slice(0, 7) === period.slice(0, 7);
          });
          const paid = periodPayments.reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
          const due = expected;
          const isOverdue = period < `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-01`;
          return {
            period,
            due,
            paid,
            balance: Math.max(0, due - paid),
            overdue: isOverdue && paid < due,
            payments: periodPayments.map((payment) => payment.id),
          };
        }).reverse();
        const overdueBalance = periodRows.filter((period) => period.overdue).reduce((sum, period) => sum + period.balance, 0);
        rows.push({
          tenancy_id: tenancy.id,
          property_id: tenancy.property_id,
          rent_amount: tenancy.rent_amount,
          rent_frequency: tenancy.rent_frequency || 'monthly',
          rent_due_day: tenancy.rent_due_day || null,
          rent_change_history: tenancy.rent_change_history || [],
          total_confirmed_paid: totalConfirmed,
          outstanding_balance: Math.max(overdueBalance, balance),
          arrears: Math.max(overdueBalance, balance) > 0,
          period_rows: periodRows,
          payment_history: recorded.map((payment) => ({
            id: payment.id,
            amount: payment.amount,
            payment_date: payment.payment_date,
            reference: payment.reference,
            status: payment.status,
            confirmed: payment.status === 'approved',
            created_at: payment.created_at,
          })),
        });
      }
      return json({ ledger: rows });
    }

    if (path === 'activity-logs' && method === 'GET') {
      if (profile?.role !== 'landlord') return json({ error: 'Unauthorized' }, 403);
      const { data: ownedProperties } = await admin
        .from('properties')
        .select('id')
        .eq('landlord_id', user.id);
      const propertyIds = (ownedProperties || []).map((property) => property.id);
      if (!propertyIds.length) return json({ activity_logs: [] });
      const { data, error } = await admin
        .from('activity_logs')
        .select('*, user:profiles(name,email), property:properties(address_line1,postcode)')
        .in('property_id', propertyIds)
        .order('created_at', { ascending: false })
        .limit(30);
      if (error) return json({ error: error.message }, 500);
      return json({ activity_logs: data });
    }

    if (path === 'tenant/dashboard' && method === 'GET') {
      if (profile?.role !== 'tenant') return json({ error: 'Tenant access required' }, 403);
      const { data: occupancy } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id, first_name, last_name, email, is_lead')
        .eq('user_id', user.id);
      const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
      if (tenancyIds.length === 0) return json({ tenant: { name: profile.name || user.email }, tenancy: null, property: null, landlord: null, room: null, inspections: [], maintenance: [], unread_messages: 0, unread_notifications: 0 });

      const { data: tenancies } = await admin.from('tenancies').select('*').in('id', tenancyIds).order('created_at', { ascending: false });
      const tenancy = (tenancies || []).find(tenancyIsActive) || null;
      if (!tenancy) return json({ tenant: { name: profile.name || user.email }, tenancy: null, property: null, landlord: null, room: null, inspections: [], maintenance: [], unread_messages: 0, unread_notifications: 0 });

      const [{ data: property }, { data: building }, { data: landlord }, { data: assignments }, { data: inspections }, { data: maintenance }, { count: unreadMessages }, { count: unreadNotifications }] = await Promise.all([
        tenancy.property_id
          ? admin.from('properties').select('*').eq('id', tenancy.property_id).maybeSingle()
          : Promise.resolve({ data: null }),
        tenancy.building_id
          ? admin.from('buildings').select('id,name,address_line1,address_line2,city,postcode').eq('id', tenancy.building_id).maybeSingle()
          : Promise.resolve({ data: null }),
        admin.from('profiles').select('id,name,email,phone').eq('id', tenancy.landlord_id).maybeSingle(),
        admin.from('tenancy_room_assignments').select('room_id, rooms(*)').eq('tenancy_id', tenancy.id).is('ended_at', null),
        admin.from('inspections').select('*').eq('tenancy_id', tenancy.id).gte('scheduled_at', new Date().toISOString()).neq('status', 'cancelled').order('scheduled_at', { ascending: true }).limit(10),
        admin.from('maintenance_requests').select('*').eq('tenancy_id', tenancy.id).neq('status', 'closed').neq('status', 'resolved').order('created_at', { ascending: false }).limit(20),
        admin.from('messages').select('id', { count: 'exact', head: true }).eq('tenancy_id', tenancy.id).eq('recipient_id', user.id).is('read_at', null),
        admin.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', user.id).is('read_at', null),
      ]);
      const room = assignments?.[0]?.rooms || null;
      const occupant = occupancy.find((item) => item.tenancy_id === tenancy.id);
      const { data: buildingProperties } = tenancy.scope === 'building' && tenancy.building_id
        ? await admin.from('properties').select('id,name,address_line1,unit_name,building_id').eq('building_id', tenancy.building_id).eq('landlord_id', tenancy.landlord_id).is('archived_at', null)
        : { data: [] };
      return json({
        tenant: { name: occupant ? [occupant.first_name, occupant.last_name].filter(Boolean).join(' ').trim() || profile.name || user.email : profile.name || user.email, email: occupant?.email || user.email },
        tenancy,
        property,
        building,
        building_properties: buildingProperties || [],
        landlord: landlord ? { name: landlord.name, email: landlord.email, phone: landlord.phone } : null,
        room,
        inspections: inspections || [],
        maintenance: maintenance || [],
        unread_messages: unreadMessages || 0,
        unread_notifications: unreadNotifications || 0,
      });
    }

    if (path === 'tenant/tenancies' && method === 'GET') {
      if (profile?.role !== 'tenant') return json({ error: 'Tenant access required' }, 403);
      const { data: occupancy, error: occupancyError } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id,first_name,last_name,email,is_lead')
        .eq('user_id', user.id);
      if (occupancyError) return json({ error: occupancyError.message }, 500);
      const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
      if (tenancyIds.length === 0) return json({ tenancies: [] });
      const { data: tenancies, error: tenancyError } = await admin
        .from('tenancies')
        .select('*')
        .in('id', tenancyIds)
        .order('created_at', { ascending: false });
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      const activeTenancies = (tenancies || []).filter(tenancyIsActive);
      const propertyIds = [...new Set(activeTenancies.map((tenancy) => tenancy.property_id).filter(Boolean))];
      const buildingIds = [...new Set(activeTenancies.map((tenancy) => tenancy.building_id).filter(Boolean))];
      const [{ data: properties, error: propertiesError }, { data: buildings, error: buildingsError }] = await Promise.all([
        propertyIds.length
          ? admin.from('properties').select('id,name,address_line1,building_id').in('id', propertyIds).is('archived_at', null)
          : Promise.resolve({ data: [], error: null }),
        buildingIds.length
          ? admin.from('buildings').select('id,name,address_line1').in('id', buildingIds).is('archived_at', null)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (propertiesError || buildingsError) return json({ error: propertiesError?.message || buildingsError?.message }, 500);
      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const buildingById = new Map((buildings || []).map((building) => [building.id, building]));
      return json({
        tenancies: activeTenancies.map((tenancy) => ({
          ...tenancy,
          property: propertyById.get(tenancy.property_id) || null,
          building: buildingById.get(tenancy.building_id) || null,
          occupant: (occupancy || []).find((item) => item.tenancy_id === tenancy.id) || null,
        })),
      });
    }

    if (path === 'me' && method === 'GET') {
      return json({ user: { id: user.id, email: user.email, user_metadata: user.user_metadata }, profile });
    }

    if (path === 'me' && method === 'PATCH') {
      const body = await request.json();
      const updates = {};
      if (body.name !== undefined) updates.name = body.name;
      if (body.phone !== undefined) updates.phone = body.phone;
      if (body.country !== undefined) updates.country = body.country;
      if (body.job_title !== undefined) updates.job_title = body.job_title;
      if (body.income_range !== undefined) updates.income_range = body.income_range;
      if (!Object.keys(updates).length) return json({ error: 'No profile fields provided' }, 400);
      const { data, error } = await admin.from('profiles').update(updates).eq('id', user.id).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ profile: data });
    }

    // ===== PROPERTIES =====
    if (path === 'properties' && method === 'GET') {
      let q = admin.from('properties').select('*').is('archived_at', null).order('created_at', { ascending: false });
      if (profile?.role === 'landlord') q = q.eq('landlord_id', user.id);
      else {
        const ids = await getTenantPropertyIds(admin, user.id);
        if (ids.length === 0) return json({ properties: [] });
        q = q.in('id', ids);
      }
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      return json({ properties: await Promise.all((data || []).map((property) => signPropertyPhotos(admin, property))) });
    }

    if (path === 'properties' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create properties' }, 403);
      await ensurePropertyCreationAllowed(admin, user.id);
      const body = await request.json();
      let photoPaths = [];
      try {
        photoPaths = validateOwnedStorageReferences(user.id, 'property-photos', body.photo_urls ?? []);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      try {
        await signStorageReferences(admin, 'property-photos', photoPaths, 900, user.id);
      } catch (error) {
        return json({ error: error.message }, 500);
      }
      const { data, error } = await admin
        .from('properties')
        .insert({
          landlord_id: user.id,
          building_id: body.building_id || null,
          management_mode: body.building_id ? 'building_unit' : 'standalone',
          name: body.name || body.unit_name || null,
          unit_name: body.unit_name || body.name || null,
          property_type: body.property_type || null,
          bedrooms: body.bedrooms == null ? null : Number(body.bedrooms),
          bathrooms: body.bathrooms == null ? null : Number(body.bathrooms),
          floor_count: body.floor_count == null ? null : Number(body.floor_count),
          description: body.description || null,
          area_sqm: body.area_sqm == null ? null : Number(body.area_sqm),
          address_line1: body.address_line1,
          address_line2: body.address_line2 || null,
          city: body.city || null,
          postcode: body.postcode || null,
          country: body.country || 'UK',
          photo_urls: photoPaths,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ property: data }, 201);
    }

    const propMatch = path.match(/^properties\/([^/]+)$/);
    if (propMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can remove properties' }, 403);
      const propertyId = propMatch[1];
      const { data: property } = await admin
        .from('properties')
        .select('id, landlord_id, building_id, name, address_line1')
        .eq('id', propertyId)
        .eq('landlord_id', user.id)
        .maybeSingle();
      if (!property) return json({ error: 'Property not found or not authorized' }, 404);

      const [{ data: tenanciesForProperty }, { data: activeTenancies }, { data: activeAssignments }, { data: inspections }, { data: maintenance }, { data: documents }, { data: inventories }] = await Promise.all([
        admin.from('tenancies').select('id').eq('property_id', propertyId),
        admin.from('tenancies').select('id,end_date').eq('property_id', propertyId).eq('status', 'active'),
        admin.from('tenancy_room_assignments').select('id, tenancies!inner(property_id)').eq('tenancies.property_id', propertyId).is('ended_at', null),
        admin.from('inspections').select('id').eq('property_id', propertyId),
        admin.from('maintenance_requests').select('id').eq('property_id', propertyId),
        admin.from('documents').select('id').eq('property_id', propertyId),
        admin.from('inventories').select('id').eq('property_id', propertyId),
      ]);
      const { data: activeBuildingTenancies, error: buildingTenancyError } = property.building_id
        ? await admin.from('tenancies').select('id,status,end_date').eq('building_id', property.building_id).eq('scope', 'building')
        : { data: [], error: null };
      if (buildingTenancyError) return json({ error: buildingTenancyError.message }, 500);
      const liveTenancies = [...(activeTenancies || []), ...(activeBuildingTenancies || [])]
        .filter(tenancyIsActive);
      const liveTenancyIds = [...new Set(liveTenancies.map((tenancy) => tenancy.id))];
      const { data: activeOccupants, error: activeOccupantsError } = liveTenancyIds.length
        ? await admin.from('tenancy_occupants').select('id').in('tenancy_id', liveTenancyIds).not('user_id', 'is', null)
        : { data: [], error: null };
      if (activeOccupantsError) return json({ error: activeOccupantsError.message }, 500);
      const tenancyIds = (tenanciesForProperty || []).map((tenancy) => tenancy.id);
      const { data: payments } = tenancyIds.length
        ? await admin.from('payments').select('id').in('tenancy_id', tenancyIds)
        : { data: [] };
      const blockers = {
        active_tenancies: liveTenancyIds.length,
        current_occupants: activeOccupants?.length || 0,
        active_room_assignments: activeAssignments?.length || 0,
        rent_records: payments?.length || 0,
        inspections: inspections?.length || 0,
        maintenance_records: maintenance?.length || 0,
        documents: documents?.length || 0,
        inventories: inventories?.length || 0,
      };
      const hasBlockingRecords = blockers.active_tenancies > 0 || blockers.current_occupants > 0 || blockers.active_room_assignments > 0;
      if (hasBlockingRecords) {
        return json({ error: 'Property cannot be removed while active tenancies, occupants or room assignments exist', blockers }, 409);
      }

      const { data: archived, error } = await admin
        .from('properties')
        .update({ archived_at: new Date().toISOString(), archived_by: user.id, archive_reason: 'landlord_requested_removal', updated_at: new Date().toISOString() })
        .eq('id', propertyId)
        .eq('landlord_id', user.id)
        .is('archived_at', null)
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      await createNotification(admin, {
        userId: user.id,
        type: 'property_archived',
        message: `Property removed from the active portfolio: ${property.name || property.address_line1}`,
        eventKey: `property_archived:${propertyId}`,
        data: { property_id: propertyId },
      });
      await admin.from('activity_logs').insert({
        user_id: user.id,
        property_id: propertyId,
        action: 'property_archived',
        entity_type: 'property',
        entity_id: propertyId,
        details: 'Property archived; historical records preserved',
      }).catch(() => undefined);
      return json({ success: true, property: archived, archived: true, blockers }, 200);
    }

    // ===== BUILDINGS =====
    if (path === 'buildings' && method === 'GET') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can view buildings' }, 403);
      const { data, error } = await admin.from('buildings').select('*').eq('landlord_id', user.id).is('archived_at', null).order('created_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);
      return json({ buildings: data || [] });
    }

    if (path === 'buildings' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create buildings' }, 403);
      const body = await request.json();
      if (!body.name || !body.address_line1) return json({ error: 'name and address_line1 required' }, 400);
      let photoPaths;
      try {
        photoPaths = validateOwnedStorageReferences(user.id, 'property-photos', body.photo_urls ?? []);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      const { data, error } = await admin.from('buildings').insert({
        landlord_id: user.id,
        name: body.name,
        building_type: body.building_type || null,
        address_line1: body.address_line1,
        address_line2: body.address_line2 || null,
        city: body.city || null,
        postcode: body.postcode || null,
        country: body.country || 'GB',
        description: body.description || null,
        photo_urls: photoPaths,
        floor_count: body.floor_count == null ? null : Number(body.floor_count),
        shared_facilities: Array.isArray(body.shared_facilities) ? body.shared_facilities : [],
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ building: data }, 201);
    }

    const buildingMatch = path.match(/^buildings\/([^/]+)$/);
    if (buildingMatch && method === 'GET') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can view buildings' }, 403);
      const { data: building, error } = await admin.from('buildings').select('*').eq('id', buildingMatch[1]).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
      if (error) return json({ error: error.message }, 500);
      if (!building) return json({ error: 'Not found' }, 404);
      const [{ data: properties }, { data: communalAreas }] = await Promise.all([
        admin.from('properties').select('*').eq('building_id', building.id).order('created_at', { ascending: false }),
        admin.from('communal_areas').select('*').eq('building_id', building.id).order('created_at', { ascending: false }),
      ]);
      return json({ building, properties: properties || [], communal_areas: communalAreas || [] });
    }

    if (buildingMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can modify buildings' }, 403);
      const body = await request.json();
      const allowed = ['name', 'building_type', 'address_line1', 'address_line2', 'city', 'postcode', 'country', 'description', 'photo_urls', 'shared_facilities', 'floor_count'];
      const updates = Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
      if (updates.photo_urls !== undefined) {
        try {
          updates.photo_urls = validateOwnedStorageReferences(user.id, 'property-photos', updates.photo_urls);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      updates.updated_at = new Date().toISOString();
      const { data, error } = await admin.from('buildings').update(updates).eq('id', buildingMatch[1]).eq('landlord_id', user.id).is('archived_at', null).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ building: data });
    }

    if (buildingMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can archive buildings' }, 403);
      const { data: building } = await admin.from('buildings').select('id').eq('id', buildingMatch[1]).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
      if (!building) return json({ error: 'Not found' }, 404);
      const { data: units, error: unitsError } = await admin.from('properties').select('id').eq('building_id', building.id);
      if (unitsError) return json({ error: unitsError.message }, 500);
      const unitIds = (units || []).map((unit) => unit.id);
      const [{ data: buildingTenancies, error: buildingTenancyError }, { data: unitTenancies, error: unitTenancyError }] = await Promise.all([
        admin.from('tenancies').select('id,status,end_date').eq('building_id', building.id),
        unitIds.length
          ? admin.from('tenancies').select('id,status,end_date').in('property_id', unitIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (buildingTenancyError || unitTenancyError) return json({ error: buildingTenancyError?.message || unitTenancyError?.message }, 500);
      const activeTenancies = [...(buildingTenancies || []), ...(unitTenancies || [])].filter(tenancyIsActive);
      if (activeTenancies.length) return json({ error: 'Building cannot be archived while active tenancies exist', active_tenancies: activeTenancies.length }, 409);
      const archivedAt = new Date().toISOString();
      const { error: archiveError } = await admin.from('buildings').update({
        archived_at: archivedAt,
        archived_by: user.id,
        archive_reason: 'landlord_requested_removal',
        updated_at: archivedAt,
      }).eq('id', building.id).eq('landlord_id', user.id);
      if (archiveError) return json({ error: archiveError.message }, 500);
      if (unitIds.length) {
        const { error: unitArchiveError } = await admin.from('properties').update({
          archived_at: archivedAt,
          archived_by: user.id,
          archive_reason: 'parent_building_archived',
          updated_at: archivedAt,
        }).in('id', unitIds).eq('landlord_id', user.id).is('archived_at', null);
        if (unitArchiveError) return json({ error: unitArchiveError.message }, 500);
      }
      return json({ success: true, archived: true });
    }

    // ===== ROOMS =====
    if (path === 'rooms' && method === 'GET') {
      const url = new URL(request.url);
      const propertyId = url.searchParams.get('property_id');
      if (profile?.role === 'landlord') {
        let q = admin.from('rooms').select('*').order('created_at', { ascending: false });
        if (propertyId) q = q.eq('property_id', propertyId);
        const { data: propertyIds } = await admin.from('properties').select('id').eq('landlord_id', user.id);
        const ids = (propertyIds || []).map((item) => item.id);
        if (ids.length === 0) return json({ rooms: [] });
        q = q.in('property_id', ids);
        const { data, error } = await q;
        if (error) return json({ error: error.message }, 500);
        return json({ rooms: data || [] });
      }
      const { data: occupancy } = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
      const tenancyIds = (occupancy || []).map((item) => item.tenancy_id);
      if (tenancyIds.length === 0) return json({ rooms: [] });
      const { data: assignments } = await admin.from('tenancy_room_assignments').select('room_id').in('tenancy_id', tenancyIds).is('ended_at', null);
      const roomIds = [...new Set((assignments || []).map((item) => item.room_id))];
      if (roomIds.length === 0) return json({ rooms: [] });
      const { data, error } = await admin.from('rooms').select('*').in('id', roomIds);
      if (error) return json({ error: error.message }, 500);
      return json({ rooms: data || [] });
    }

    if (path === 'rooms' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create rooms' }, 403);
      const body = await request.json();
      if (!body.property_id || !body.name) return json({ error: 'property_id and name required' }, 400);
      const { data: property } = await admin.from('properties').select('id').eq('id', body.property_id).eq('landlord_id', user.id).maybeSingle();
      if (!property) return json({ error: 'Property not found or not authorized' }, 403);
      const { data, error } = await admin.from('rooms').insert({
        property_id: body.property_id,
        name: body.name,
        room_type: body.room_type || null,
        description: body.description || null,
        dimensions: body.dimensions || null,
        furnishing: body.furnishing || null,
        rent_amount: body.rent_amount == null ? null : Number(body.rent_amount),
        status: body.status || 'available',
        photo_urls: Array.isArray(body.photo_urls) ? body.photo_urls : [],
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ room: data }, 201);
    }

    const roomMatch = path.match(/^rooms\/([^/]+)$/);
    if (roomMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can modify rooms' }, 403);
      const body = await request.json();
      const { data: room } = await admin.from('rooms').select('*, properties!inner(landlord_id)').eq('id', roomMatch[1]).maybeSingle();
      if (!room || room.properties?.landlord_id !== user.id) return json({ error: 'Room not found or not authorized' }, 403);
      const allowed = ['name', 'room_type', 'description', 'dimensions', 'furnishing', 'rent_amount', 'status', 'photo_urls'];
      const updates = Object.fromEntries(Object.entries(body).filter(([key]) => allowed.includes(key)));
      updates.updated_at = new Date().toISOString();
      const { data, error } = await admin.from('rooms').update(updates).eq('id', roomMatch[1]).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ room: data });
    }

    if (roomMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can archive rooms' }, 403);
      const { data: room } = await admin.from('rooms').select('*, properties!inner(landlord_id)').eq('id', roomMatch[1]).maybeSingle();
      if (!room || room.properties?.landlord_id !== user.id) return json({ error: 'Room not found or not authorized' }, 403);
      const { count } = await admin.from('tenancy_room_assignments').select('id', { count: 'exact', head: true }).eq('room_id', roomMatch[1]).is('ended_at', null);
      if (count && count > 0) return json({ error: 'Cannot archive a room with an active tenancy assignment' }, 409);
      const { data, error } = await admin.from('rooms').update({ archived_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('id', roomMatch[1]).select().single();
      if (error) return json({ error: error.message }, 500);
      return json({ success: true, room: data, archived: true });
    }

    // ===== COMMUNAL AREAS =====
    if (path === 'communal-areas' && method === 'GET') {
      const url = new URL(request.url);
      const buildingId = url.searchParams.get('building_id');
      const propertyId = url.searchParams.get('property_id');
      if (profile?.role !== 'landlord') {
        const { data: occupancy, error: occupancyError } = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ communal_areas: [] });
        const { data: tenancies, error: tenancyError } = await admin.from('tenancies').select('id,property_id,building_id,scope,status,end_date').in('id', tenancyIds);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const activeTenancies = (tenancies || []).filter(tenancyIsActive);
        const propertyIds = [...new Set(activeTenancies.map((item) => item.property_id).filter(Boolean))];
        const buildingIds = [...new Set(activeTenancies.map((item) => item.building_id).filter(Boolean))];
        const clauses = [];
        if (propertyIds.length) clauses.push(`property_id.in.(${propertyIds.join(',')})`);
        if (buildingIds.length) clauses.push(`building_id.in.(${buildingIds.join(',')})`);
        if (!clauses.length) return json({ communal_areas: [] });
        const { data, error } = await admin.from('communal_areas').select('*').or(clauses.join(','));
        if (error) return json({ error: error.message }, 500);
        return json({ communal_areas: data || [] });
      }
      let q = admin.from('communal_areas').select('*').order('created_at', { ascending: false });
      if (buildingId) q = q.eq('building_id', buildingId);
      if (propertyId) q = q.eq('property_id', propertyId);
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      return json({ communal_areas: data || [] });
    }

    if (path === 'communal-areas' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create communal areas' }, 403);
      const body = await request.json();
      if (!body.name || (!body.building_id && !body.property_id)) return json({ error: 'name and building_id or property_id required' }, 400);
      if (body.building_id && body.property_id) return json({ error: 'Choose a building or property scope, not both' }, 400);
      if (body.building_id) {
        const { data: building } = await admin.from('buildings').select('id').eq('id', body.building_id).eq('landlord_id', user.id).maybeSingle();
        if (!building) return json({ error: 'Building not found or not authorized' }, 403);
      }
      if (body.property_id) {
        const { data: property } = await admin.from('properties').select('id').eq('id', body.property_id).eq('landlord_id', user.id).maybeSingle();
        if (!property) return json({ error: 'Property not found or not authorized' }, 403);
      }
      const { data, error } = await admin.from('communal_areas').insert({
        building_id: body.building_id || null,
        property_id: body.property_id || null,
        name: body.name,
        area_type: body.area_type || null,
        description: body.description || null,
        photo_urls: Array.isArray(body.photo_urls) ? body.photo_urls : [],
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ communal_area: data }, 201);
    }

    // Single property: /properties/:id
    if (propMatch && method === 'GET') {
      const id = propMatch[1];
      const { data: property } = await admin.from('properties').select('*').eq('id', id).maybeSingle();
      if (!property) return json({ error: 'Not found' }, 404);
      if (profile?.role === 'landlord') {
        if (property.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);
      } else {
        const accessiblePropertyIds = await getTenantPropertyIds(admin, user.id);
        if (!accessiblePropertyIds.includes(id)) return json({ error: 'Not authorized' }, 403);
      }
      let tenancies = [];
      let inventories = [];
      if (profile?.role === 'landlord') {
        const tenancyResult = await admin.from('tenancies').select('*').eq('property_id', id);
        tenancies = tenancyResult.data || [];
        const inventoryResult = await admin.from('inventories').select('*').eq('property_id', id).order('created_at', { ascending: false });
        inventories = inventoryResult.data || [];
      } else {
        const occupancy = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy.data || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (tenancyIds.length) {
          const tenancyResult = await admin
            .from('tenancies')
            .select('*')
            .in('id', tenancyIds);
          tenancies = (tenancyResult.data || []).filter((tenancy) => tenancyIsActive(tenancy)
            && (tenancy.property_id === id
              || (tenancy.scope === 'building' && property.building_id && tenancy.building_id === property.building_id)));
        }
      }
      const { data: roomsLinked, error: roomsError } = await admin.from('rooms').select('*').eq('property_id', id).is('archived_at', null).order('created_at', { ascending: true });
      if (roomsError) return json({ error: roomsError.message }, 500);
      let rooms = roomsLinked || [];
      if (profile?.role === 'tenant') {
        const { data: roomAssignments, error: roomAssignmentsError } = await admin
          .from('tenancy_room_assignments')
          .select('room_id')
          .in('tenancy_id', (tenancies || []).map((tenancy) => tenancy.id))
          .is('ended_at', null);
        if (roomAssignmentsError) return json({ error: roomAssignmentsError.message }, 500);
        const allowedRoomIds = new Set((roomAssignments || []).map((assignment) => assignment.room_id));
        rooms = rooms.filter((room) => allowedRoomIds.has(room.id));
      }
      const { data: inventoriesLinked } = await admin.from('inventories').select('*').eq('property_id', id).order('created_at', { ascending: false });
      let { data: inspections } = await admin.from('inspections').select('*').eq('property_id', id).order('created_at', { ascending: false });
      let { data: issues } = await admin.from('issues').select('*').eq('property_id', id).order('created_at', { ascending: false });
      let complianceQuery = admin.from('compliance_items').select('*');
      complianceQuery = property.building_id
        ? complianceQuery.or(`property_id.eq.${id},building_id.eq.${property.building_id}`)
        : complianceQuery.eq('property_id', id);
      let { data: compliance } = await complianceQuery;
      const propertyTenancyIds = [...new Set((tenancies || []).map((tenancy) => tenancy.id))];
      let { data: contracts } = propertyTenancyIds.length
        ? await admin.from('contracts').select('*').in('tenancy_id', propertyTenancyIds)
        : { data: [], error: null };
      if (profile?.role === 'tenant') {
        const tenancyIds = [...new Set((tenancies || []).map((tenancy) => tenancy.id))];
        const { data: shares, error: sharesError } = tenancyIds.length
          ? await admin.from('inventory_shares').select('inventory_id, tenancy_id').in('tenancy_id', tenancyIds)
          : { data: [], error: null };
        if (sharesError) return json({ error: sharesError.message }, 500);
        const sharedPairs = new Set((shares || []).map((share) => `${share.inventory_id}:${share.tenancy_id}`));
        inventories = (inventoriesLinked || []).filter((inventory) =>
          (tenancies || []).some((tenancy) =>
            sharedPairs.has(`${inventory.id}:${tenancy.id}`)
            && (!inventory.tenancy_id || inventory.tenancy_id === tenancy.id)
          )
        );
        const tenancyIdsForProperty = new Set(tenancies.map((tenancy) => tenancy.id));
        inspections = (inspections || []).filter((inspection) =>
          inspection.tenancy_id && tenancyIdsForProperty.has(inspection.tenancy_id)
        );
        issues = (issues || []).filter((issue) =>
          issue.tenancy_id && tenancyIdsForProperty.has(issue.tenancy_id)
        );
        compliance = (compliance || []).filter((item) => item.shared_with_tenant
          && item.document_status === 'verified_by_landlord'
          && (!item.tenancy_id || tenancyIdsForProperty.has(item.tenancy_id)));
        contracts = (contracts || []).filter((contract) => tenancies.some((tenancy) => tenancy.id === contract.tenancy_id));
      }
      const propertyWithPhotos = await signPropertyPhotos(admin, property);
      const contractTenancyIds = [...new Set((contracts || []).map((contract) => contract.tenancy_id).filter(Boolean))];
      const [{ data: contractTenancies }, { data: contractOccupants }] = contractTenancyIds.length
        ? await Promise.all([
          admin.from('tenancies').select('id, landlord_id, tenant_id').in('id', contractTenancyIds),
          admin.from('tenancy_occupants').select('tenancy_id, user_id').in('tenancy_id', contractTenancyIds).not('user_id', 'is', null),
        ])
        : [{ data: [] }, { data: [] }];
      const contractOwnersByTenancy = new Map();
      for (const tenancy of contractTenancies || []) {
        contractOwnersByTenancy.set(tenancy.id, new Set([tenancy.landlord_id, tenancy.tenant_id].filter(Boolean)));
      }
      for (const occupant of contractOccupants || []) {
        contractOwnersByTenancy.get(occupant.tenancy_id)?.add(occupant.user_id);
      }
      const tenantTenancyIds = new Set((tenancies || []).map((tenancy) => tenancy.id));
      const signedInventories = await Promise.all((inventories || []).map(async (inventory) => {
        const photos = await signStorageReferences(admin, 'property-evidence', inventory.photos_json || [], 900, inventory.created_by || []);
        return { ...inventory, photos_json: photos, photos };
      }));
      const signedInspections = await Promise.all((inspections || []).map(async (inspection) => {
        const canSeePhotos = profile?.role === 'landlord'
          || (inspection.tenancy_id && tenantTenancyIds.has(inspection.tenancy_id))
          || inspection.created_by === user.id;
        return {
          ...inspection,
          before_photos_json: canSeePhotos ? await signStorageReferences(admin, 'inspections', inspection.before_photos_json || [], 900, inspection.created_by || []) : [],
          after_photos_json: canSeePhotos ? await signStorageReferences(admin, 'inspections', inspection.after_photos_json || [], 900, inspection.created_by || []) : [],
        };
      }));
      const signedIssues = await Promise.all((issues || []).map(async (issue) => ({
        ...issue,
        photos_json: await signStorageReferences(admin, 'issues', issue.photos_json || [], 900, issue.created_by || []),
      })));
      const signedContracts = await Promise.all((contracts || []).map(async (contract) => ({
        ...contract,
        file_url: contract.file_path || contract.file_url
          ? await createAuthorizedStorageUrl(admin, 'contracts', contract.file_path || contract.file_url, 900, [
            ...(contractOwnersByTenancy.get(contract.tenancy_id) || []),
          ])
          : contract.file_url,
      })));
      const signedCompliance = await Promise.all((compliance || []).map(async (item) => ({
        ...item,
        file_url: item.file_path
          ? await createAuthorizedStorageUrl(admin, 'documents', item.file_path, 900, item.uploaded_by || [])
          : null,
      })));
      return json({
        property: propertyWithPhotos,
        tenancies: tenancies || [],
        rooms,
        inventories: signedInventories,
        inspections: signedInspections,
        issues: signedIssues,
        compliance: signedCompliance,
        contracts: signedContracts,
      });
    }

    if (propMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can modify properties' }, 403);
      const id = propMatch[1];
      const { data: existing, error: existingError } = await admin.from('properties').select('landlord_id, name, address_line1, address_line2, city, postcode, country, photo_urls, property_type, bedrooms, bathrooms, floor_count, description, area_sqm').eq('id', id).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Not found' }, 404);
      if (existing.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);
      const body = await request.json();
      let photoPaths;
      if (body.photo_urls !== undefined) {
        try {
          photoPaths = validateOwnedStorageReferences(user.id, 'property-photos', body.photo_urls);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        try {
          await signStorageReferences(admin, 'property-photos', photoPaths, 900, user.id);
        } catch (error) {
          return json({ error: error.message }, 500);
        }
      }
      const updates = {
        name: body.name !== undefined ? body.name : existing.name,
        address_line1: body.address_line1 || existing.address_line1,
        address_line2: body.address_line2 !== undefined ? body.address_line2 : existing.address_line2,
        city: body.city !== undefined ? body.city : existing.city,
        postcode: body.postcode !== undefined ? body.postcode : existing.postcode,
        country: body.country !== undefined ? body.country : existing.country,
        property_type: body.property_type !== undefined ? body.property_type : existing.property_type,
        bedrooms: body.bedrooms !== undefined ? (body.bedrooms === null ? null : Number(body.bedrooms)) : existing.bedrooms,
        bathrooms: body.bathrooms !== undefined ? (body.bathrooms === null ? null : Number(body.bathrooms)) : existing.bathrooms,
        floor_count: body.floor_count !== undefined ? (body.floor_count === null ? null : Number(body.floor_count)) : existing.floor_count,
        description: body.description !== undefined ? body.description : existing.description,
        area_sqm: body.area_sqm !== undefined ? (body.area_sqm === null ? null : Number(body.area_sqm)) : existing.area_sqm,
        photo_urls: photoPaths !== undefined ? photoPaths : existing.photo_urls,
      };
      const { data: updated, error: updateError } = await admin.from('properties').update(updates).eq('id', id).select().single();
      if (updateError) return json({ error: updateError.message }, 400);
      return json({ property: await signPropertyPhotos(admin, updated) });
    }

    // ===== TENANCIES =====
    if (path === 'tenancies' && method === 'GET') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can list tenancies' }, 403);
      const { data: tenancies, error } = await admin
        .from('tenancies')
        .select('*')
        .eq('landlord_id', user.id)
        .order('created_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);

      const rows = tenancies || [];
      const propertyIds = [...new Set(rows.map((tenancy) => tenancy.property_id).filter(Boolean))];
      const buildingIds = [...new Set(rows.map((tenancy) => tenancy.building_id).filter(Boolean))];
      const tenancyIds = rows.map((tenancy) => tenancy.id);
      const [propertyResult, buildingResult, occupantResult] = await Promise.all([
        propertyIds.length
          ? admin.from('properties').select('id, name, address_line1').in('id', propertyIds).eq('landlord_id', user.id)
          : Promise.resolve({ data: [] }),
        buildingIds.length
          ? admin.from('buildings').select('id, name').in('id', buildingIds).eq('landlord_id', user.id)
          : Promise.resolve({ data: [] }),
        tenancyIds.length
          ? admin.from('tenancy_occupants').select('tenancy_id, first_name, last_name, email, is_lead').in('tenancy_id', tenancyIds)
          : Promise.resolve({ data: [] }),
      ]);
      const queryError = [propertyResult.error, buildingResult.error, occupantResult.error].find(Boolean);
      if (queryError) return json({ error: queryError.message }, 500);
      const properties = propertyResult.data;
      const buildings = buildingResult.data;
      const occupants = occupantResult.data;
      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const buildingById = new Map((buildings || []).map((building) => [building.id, building]));
      const occupantsByTenancy = new Map();
      for (const occupant of occupants || []) {
        const current = occupantsByTenancy.get(occupant.tenancy_id) || [];
        current.push(occupant);
        occupantsByTenancy.set(occupant.tenancy_id, current);
      }

      return json({
        tenancies: rows.map((tenancy) => {
          const property = propertyById.get(tenancy.property_id) || null;
          const building = buildingById.get(tenancy.building_id) || null;
          return {
            ...tenancy,
            property_label: property?.name || property?.address_line1 || null,
            building_label: building?.name || null,
            occupants: occupantsByTenancy.get(tenancy.id) || [],
          };
        }),
      });
    }

    if (path === 'tenancies' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create tenancies' }, 403);
      const body = await request.json();
      const rawScope = String(body.scope || 'standalone');
      const scope = rawScope === 'whole_property' ? 'standalone' : rawScope;
      const allowedScopes = ['standalone', 'flat_unit', 'building', 'room'];
      if (!allowedScopes.includes(scope)) return json({ error: 'Invalid tenancy scope' }, 400);

      if (scope === 'building') {
        if (!body.building_id) return json({ error: 'building_id required for a whole-building tenancy' }, 400);
        const { data: ownedBuilding } = await admin.from('buildings').select('id').eq('id', body.building_id).eq('landlord_id', user.id).maybeSingle();
        if (!ownedBuilding) return json({ error: 'Building not found or not authorized' }, 403);
      } else {
        if (!body.property_id) return json({ error: 'property_id required for this tenancy scope' }, 400);
        const { data: ownedProperty } = await admin.from('properties').select('id, building_id').eq('id', body.property_id).eq('landlord_id', user.id).maybeSingle();
        if (!ownedProperty) return json({ error: 'Property not found or not authorized' }, 403);
        if (scope === 'flat_unit' && !ownedProperty.building_id) return json({ error: 'This property is not configured as an individual flat/unit' }, 400);
        if (scope === 'flat_unit' && body.building_id !== ownedProperty.building_id) return json({ error: 'Flat/unit tenancy must use the property’s building' }, 400);
        if (scope === 'flat_unit') {
          const { data: ownedBuilding } = await admin.from('buildings').select('id').eq('id', ownedProperty.building_id).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
          if (!ownedBuilding) return json({ error: 'The property building is not managed by this landlord' }, 403);
        }
        if (scope === 'standalone' && ownedProperty.building_id) return json({ error: 'Use the individual flat/unit scope for a property inside a building' }, 400);
      }

      const tenants = Array.isArray(body.tenants) && body.tenants.length
        ? body.tenants
        : (body.tenant_email ? [{ first_name: body.first_name || '', last_name: body.last_name || '', email: body.tenant_email, is_lead: true }] : []);
      if (tenants.length === 0) return json({ error: 'At least one tenant is required' }, 400);

      const seenEmails = new Set();
      const normalizedTenants = tenants.map((tenant, index) => {
        const email = normalizeEmail(tenant.email);
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('A valid tenant email is required');
        if (seenEmails.has(email)) throw new Error(`Duplicate tenant email: ${email}`);
        seenEmails.add(email);
        return {
          first_name: String(tenant.first_name || '').trim(),
          last_name: String(tenant.last_name || '').trim(),
          email,
          is_lead: tenants.length === 1 ? true : !!tenant.is_lead,
        };
      });
      const leadCount = normalizedTenants.filter((tenant) => tenant.is_lead).length;
      if (leadCount !== 1) return json({ error: 'Exactly one lead tenant is required' }, 400);

      const leadTenant = normalizedTenants.find((tenant) => tenant.is_lead);
      const { data: leadProfile } = await admin.from('profiles').select('id').eq('email', leadTenant.email).maybeSingle();
      const roomIds = scope === 'room'
        ? [...new Set((Array.isArray(body.room_ids) ? body.room_ids : []).map((id) => String(id)).filter(Boolean))]
        : [];

      let activeConflicts = [];
      if (scope === 'building') {
        const { data: buildingTenancies } = await admin
          .from('tenancies')
          .select('id, scope')
          .eq('building_id', body.building_id)
          .eq('status', 'active')
          .or('end_date.is.null,end_date.gte.' + new Date().toISOString().slice(0, 10));
        activeConflicts = buildingTenancies || [];
      } else {
        const { data: propertyTenancies } = await admin
          .from('tenancies')
          .select('id, scope')
          .eq('property_id', body.property_id)
          .eq('status', 'active')
          .or('end_date.is.null,end_date.gte.' + new Date().toISOString().slice(0, 10));
        activeConflicts = propertyTenancies || [];
      }

      if (scope === 'standalone' || scope === 'flat_unit') {
        if (activeConflicts.some((tenancy) => ['standalone', 'flat_unit', 'building', 'whole_property'].includes(tenancy.scope))) {
          return json({ error: 'An active whole-property or building tenancy exists for this property' }, 409);
        }
        if (activeConflicts.some((tenancy) => tenancy.scope === 'room')) {
          return json({ error: 'An active room tenancy exists for this property' }, 409);
        }
      }
      if (scope === 'building' && activeConflicts.length) {
        return json({ error: 'An active tenancy already exists for this building' }, 409);
      }
      if (scope === 'room' && activeConflicts.some((tenancy) => ['standalone', 'flat_unit', 'building', 'whole_property'].includes(tenancy.scope))) {
        return json({ error: 'An active property-level tenancy exists for this property' }, 409);
      }

      if (scope === 'room' && roomIds.length === 0) return json({ error: 'At least one room is required for a room-based tenancy' }, 400);

      if (scope === 'room') {
        const { data: rooms } = await admin.from('rooms').select('id, property_id, status').in('id', roomIds);
        if (!rooms || rooms.length !== roomIds.length) return json({ error: 'One or more rooms could not be found' }, 400);
        for (const room of rooms) {
          if (room.property_id !== body.property_id) return json({ error: 'Room and tenancy must belong to the same property' }, 400);
          if (room.status === 'unavailable') return json({ error: `Room ${room.id} is unavailable` }, 409);
          const { data: activeAssignments } = await admin.from('tenancy_room_assignments').select('id').eq('room_id', room.id).is('ended_at', null).limit(1);
          if (activeAssignments?.length) return json({ error: 'Room is already assigned to an active tenancy' }, 409);
        }
      }

      const { data: tenancy, error } = await admin.from('tenancies').insert({
        property_id: scope === 'building' ? null : body.property_id,
        building_id: scope === 'building' || scope === 'flat_unit' ? body.building_id : null,
        landlord_id: user.id,
        tenant_id: leadProfile?.id || null,
        tenant_email: leadTenant.email,
        start_date: body.start_date || null,
        end_date: body.end_date || null,
        rent_amount: body.rent_amount || null,
        rent_frequency: body.rent_frequency || 'monthly',
        deposit_amount: body.deposit_amount || null,
        scope,
        tenancy_type: body.tenancy_type || 'fixed',
        status: 'active',
      }).select().single();
      if (error) return json({ error: error.message }, 400);

      if (scope === 'room') {
        for (const roomId of roomIds) {
          const { error: assignmentError } = await admin.from('tenancy_room_assignments').insert({
            tenancy_id: tenancy.id,
            room_id: roomId,
            assigned_at: body.start_date || new Date().toISOString(),
            rent_amount: body.rent_amount || null,
            created_by: user.id,
          });
          if (assignmentError) {
            await admin.from('tenancies').delete().eq('id', tenancy.id).eq('landlord_id', user.id);
            if (assignmentError.code === '23505') return json({ error: 'Room is already assigned to an active tenancy' }, 409);
            if (/same property|cancelled|active tenancy|room/i.test(assignmentError.message || '')) {
              return json({ error: assignmentError.message }, 409);
            }
            return json({ error: 'Could not assign room to tenancy' }, 400);
          }
        }
      }

      const occupants = [];
      const invitations = [];
      const warnings = [];
      for (const tenant of normalizedTenants) {
        const { data: occupant, error: occupantError } = await admin.from('tenancy_occupants').insert({
          tenancy_id: tenancy.id,
          user_id: null,
          first_name: tenant.first_name,
          last_name: tenant.last_name,
          email: tenant.email,
          is_lead: tenant.is_lead,
        }).select().single();
        if (occupantError) {
          warnings.push(`Could not create occupant ${tenant.email}: ${occupantError.message}`);
          continue;
        }

        const existingProfile = await admin.from('profiles').select('id').eq('email', tenant.email).maybeSingle();
        const token = createInvitationToken();
        const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const { data: invitation, error: invitationError } = await admin.from('tenancy_invitations').insert({
          tenancy_id: tenancy.id,
          occupant_id: occupant.id,
          email: tenant.email,
          token_hash: hashInvitationToken(token),
          status: 'pending',
          expires_at: expiresAt,
          sent_at: new Date().toISOString(),
          created_by: user.id,
        }).select().single();
        if (invitationError) {
          warnings.push(`Could not create invitation for ${tenant.email}: ${invitationError.message}`);
          continue;
        }

        if (existingProfile.data?.id) {
          await admin.from('tenancy_occupants').update({ user_id: existingProfile.data.id }).eq('id', occupant.id);
        }

        const inviteLink = `${getAppBaseUrl()}/?inviteToken=${encodeURIComponent(token)}&inviteEmail=${encodeURIComponent(tenant.email)}`;
        let emailStatus = 'not_sent';
        let emailErrorMessage = null;
        if (resendApiKey) {
          try {
            await sendEmailWithResend({
              to: tenant.email,
              from: resendFromEmail,
              replyTo: user.email,
              subject: 'You’ve been invited to HomeProof',
              text: `You have been invited to manage your tenancy on HomeProof. Open this link: ${inviteLink}`,
              html: `<p>You have been invited to manage your tenancy on HomeProof.</p><p><a href="${inviteLink}">Accept your invitation</a></p><p>This invitation expires in 7 days and can only be used by ${tenant.email}.</p>`,
            });
            emailStatus = 'sent';
            await admin.from('tenancy_invitations').update({
              email_status: 'sent',
              email_error: null,
              email_sent_at: new Date().toISOString(),
              sent_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            }).eq('id', invitation.id);
          } catch (emailError) {
            emailStatus = 'failed';
            emailErrorMessage = emailError.message;
            await admin.from('tenancy_invitations').update({
              email_status: 'failed',
              email_error: emailErrorMessage,
              sent_at: null,
              updated_at: new Date().toISOString(),
            }).eq('id', invitation.id);
            warnings.push(`Could not email ${tenant.email}: ${emailErrorMessage}`);
          }
        } else {
          emailStatus = 'failed';
          emailErrorMessage = 'Email provider is not configured.';
          await admin.from('tenancy_invitations').update({
            email_status: 'failed',
            email_error: emailErrorMessage,
            sent_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', invitation.id);
          warnings.push(`Email was not sent to ${tenant.email}: ${emailErrorMessage}`);
        }
        await createNotification(admin, {
          userId: existingProfile.data?.id || null,
          type: 'tenant_invitation_created',
          message: 'You have been invited to a tenancy.',
          eventKey: `invitation_created:${invitation.id}`,
          data: { invitation_id: invitation.id, tenancy_id: tenancy.id, occupant_id: occupant.id },
        });
        await createNotification(admin, {
          userId: user.id,
          type: 'tenant_invitation_created',
          message: `Tenant invitation prepared for ${tenant.email}.`,
          eventKey: `landlord_invitation_created:${invitation.id}`,
          data: { invitation_id: invitation.id, tenancy_id: tenancy.id, email_status: emailStatus },
        });
        occupants.push(occupant);
        invitations.push({
          id: invitation.id,
          tenant_name: [tenant.first_name, tenant.last_name].filter(Boolean).join(' ').trim() || tenant.email,
          email: tenant.email,
          status: 'pending',
          email_status: emailStatus,
          email_error: emailErrorMessage,
          expires_at: expiresAt,
          invite_link: inviteLink,
        });
      }

      return json({ tenancy, occupants, invitations, warning: warnings.join(' ') || null }, 201);
    }

    if (path === 'invitations' && method === 'GET') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can view invitations' }, 403);
      const url = new URL(request.url);
      const propertyId = url.searchParams.get('property_id');
      const { data: invitations, error } = await admin
        .from('tenancy_invitations')
        .select('*')
        .eq('created_by', user.id)
        .order('created_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);

      const rows = [];
      for (const invitation of invitations || []) {
        const [{ data: tenancy }, { data: occupant }] = await Promise.all([
          admin.from('tenancies').select('id, property_id, tenant_email, scope').eq('id', invitation.tenancy_id).maybeSingle(),
          admin.from('tenancy_occupants').select('id, first_name, last_name, email, is_lead').eq('id', invitation.occupant_id).maybeSingle(),
        ]);
        if (!tenancy) continue;
        if (propertyId && tenancy.property_id !== propertyId) continue;
        const [{ data: property }, { data: assignments }] = await Promise.all([
          admin.from('properties').select('id, name, address_line1').eq('id', tenancy.property_id).maybeSingle(),
          admin.from('tenancy_room_assignments').select('room_id').eq('tenancy_id', tenancy.id).is('ended_at', null),
        ]);
        let rooms = [];
        if (assignments?.length) {
          const roomIds = [...new Set(assignments.map((item) => item.room_id))];
          const { data: roomRows } = await admin.from('rooms').select('id, name').in('id', roomIds);
          rooms = roomRows || [];
        }
        let status = invitation.status;
        if (status === 'pending' && new Date(invitation.expires_at) <= new Date()) status = 'expired';
        rows.push({
          id: invitation.id,
          tenant_name: occupant ? [occupant.first_name, occupant.last_name].filter(Boolean).join(' ').trim() || occupant.email : invitation.email,
          email: invitation.email,
          status,
          email_status: invitation.email_status || 'not_sent',
          email_error: invitation.email_error || null,
          expires_at: invitation.expires_at,
          accepted_at: invitation.accepted_at,
          revoked_at: invitation.revoked_at,
          property: property ? { id: property.id, name: property.name || property.address_line1, address_line1: property.address_line1 } : null,
          rooms,
        });
      }
      return json({ invitations: rows });
    }

    if (path === 'invitations/accept' && method === 'POST') {
      const body = await request.json();
      const token = String(body.token || '').trim();
      if (!token) return json({ error: 'Invitation token required' }, 400);
      const { data: acceptance, error: acceptanceError } = await admin.rpc('accept_tenancy_invitation', {
        p_token_hash: hashInvitationToken(token),
        p_user_id: user.id,
        p_user_email: normalizeEmail(user.email),
      });
      if (acceptanceError) return json({ error: acceptanceError.message }, 500);
      if (!acceptance?.success) {
        return json({ error: acceptance?.error || 'Invitation could not be accepted' }, acceptance?.status || 409);
      }
      await createNotification(admin, {
        userId: acceptance.landlord_id,
        type: 'tenant_invitation_accepted',
        message: 'A tenant accepted their invitation.',
        eventKey: `invitation_accepted:${acceptance.invitation_id}`,
        data: { invitation_id: acceptance.invitation_id, tenancy_id: acceptance.tenancy_id },
      });
      return json({ success: true, tenancy_id: acceptance.tenancy_id });
    }

    const invitationMatch = path.match(/^invitations\/([^/]+)\/(resend|revoke)$/);
    if (invitationMatch && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage invitations' }, 403);
      const invitationId = invitationMatch[1];
      const action = invitationMatch[2];
      const { data: invitation } = await admin.from('tenancy_invitations').select('*').eq('id', invitationId).eq('created_by', user.id).maybeSingle();
      if (!invitation) return json({ error: 'Invitation not found' }, 404);
      if (action === 'revoke') {
        if (invitation.status !== 'pending') return json({ error: 'Only pending invitations can be revoked' }, 409);
        const { data: revoked, error: revokeError } = await admin.from('tenancy_invitations').update({
          status: 'revoked', revoked_at: new Date().toISOString(), updated_at: new Date().toISOString(),
        }).eq('id', invitationId).eq('status', 'pending').select('id').maybeSingle();
        if (revokeError) return json({ error: revokeError.message }, 500);
        if (!revoked) return json({ error: 'Invitation status changed. Refresh and try again.' }, 409);
        return json({ success: true, status: 'revoked' });
      }
      if (invitation.status === 'accepted') return json({ error: 'Accepted invitations cannot be resent' }, 400);
      const [{ data: tenancy, error: tenancyError }, { data: occupant, error: occupantError }] = await Promise.all([
        admin.from('tenancies').select('id,landlord_id,status,end_date').eq('id', invitation.tenancy_id).maybeSingle(),
        admin.from('tenancy_occupants').select('id,tenancy_id,email,user_id').eq('id', invitation.occupant_id).maybeSingle(),
      ]);
      if (tenancyError || occupantError) return json({ error: tenancyError?.message || occupantError?.message }, 500);
      if (!tenancy || tenancy.landlord_id !== user.id || !tenancyIsActive(tenancy)
        || !occupant || occupant.tenancy_id !== tenancy.id
        || normalizeEmail(occupant.email) !== normalizeEmail(invitation.email)) {
        return json({ error: 'Invitation is not valid for an active tenancy' }, 410);
      }
      const token = createInvitationToken();
      const { data: renewed, error: renewError } = await admin.from('tenancy_invitations').update({
        token_hash: hashInvitationToken(token),
        status: 'pending',
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        revoked_at: null,
        sent_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq('id', invitationId).eq('status', invitation.status).select('id').maybeSingle();
      if (renewError) return json({ error: renewError.message }, 500);
      if (!renewed) return json({ error: 'Invitation status changed. Refresh and try again.' }, 409);
      const inviteLink = `${getAppBaseUrl()}/?inviteToken=${encodeURIComponent(token)}&inviteEmail=${encodeURIComponent(invitation.email)}`;
      let emailStatus = 'not_sent';
      let emailErrorMessage = null;
      if (resendApiKey) {
        try {
          await sendEmailWithResend({
            to: invitation.email,
            from: resendFromEmail,
            replyTo: user.email,
            subject: 'Reminder: you are invited to HomeProof',
            text: `Open this invitation link: ${inviteLink}`,
            html: `<p>You have been invited to manage your tenancy on HomeProof.</p><p><a href="${inviteLink}">Accept invitation</a></p><p>This invitation expires in 7 days and can only be used by ${invitation.email}.</p>`,
          });
          emailStatus = 'sent';
          await admin.from('tenancy_invitations').update({
            email_status: 'sent',
            email_error: null,
            email_sent_at: new Date().toISOString(),
            sent_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          }).eq('id', invitationId);
        } catch (emailError) {
          emailStatus = 'failed';
          emailErrorMessage = emailError.message;
          await admin.from('tenancy_invitations').update({
            email_status: 'failed',
            email_error: emailErrorMessage,
            sent_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', invitationId);
          return json({ error: `Email could not be delivered: ${emailErrorMessage}`, status: 'pending', email_status: 'failed', invite_link: inviteLink }, 502);
        }
      } else {
        emailStatus = 'failed';
        emailErrorMessage = 'Email provider is not configured.';
        await admin.from('tenancy_invitations').update({
          email_status: 'failed',
          email_error: emailErrorMessage,
          sent_at: null,
          updated_at: new Date().toISOString(),
        }).eq('id', invitationId);
        return json({ error: emailErrorMessage, status: 'pending', email_status: 'failed', invite_link: inviteLink }, 503);
      }
      return json({ success: true, status: 'pending', email_status: emailStatus, invite_link: inviteLink });
    }

    if (path === 'tenancy-room-assignments' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create room assignments' }, 403);
      const body = await request.json();
      if (!body.tenancy_id || !body.room_id) return json({ error: 'tenancy_id and room_id required' }, 400);
      const [{ data: tenancy }, { data: room }] = await Promise.all([
        admin.from('tenancies').select('id, landlord_id, property_id, scope, status, end_date').eq('id', body.tenancy_id).maybeSingle(),
        admin.from('rooms').select('id, property_id, status').eq('id', body.room_id).maybeSingle(),
      ]);
      if (!tenancy || tenancy.landlord_id !== user.id) return json({ error: 'Tenancy not found or not authorized' }, 403);
      if (!room) return json({ error: 'Room not found' }, 404);
      if (room.property_id !== tenancy.property_id) return json({ error: 'Room and tenancy must belong to the same property' }, 400);
      if (tenancy.scope !== 'room') return json({ error: 'Only room-based tenancies can receive room assignments' }, 400);
      if (tenancy.status !== 'active') return json({ error: 'Ended or cancelled tenancies cannot receive active room assignments' }, 409);
      if (tenancy.end_date && tenancy.end_date < new Date().toISOString().slice(0, 10)) return json({ error: 'Expired tenancies cannot receive active room assignments' }, 409);
      if (room.status === 'unavailable') return json({ error: 'Room is unavailable' }, 409);

      const { data: assignment, error } = await admin.from('tenancy_room_assignments').insert({
        tenancy_id: body.tenancy_id,
        room_id: body.room_id,
        assigned_at: body.assigned_at || new Date().toISOString(),
        ended_at: null,
        rent_amount: body.rent_amount == null ? null : Number(body.rent_amount),
        created_by: user.id,
      }).select().single();
      if (error?.code === '23505') return json({ error: 'Room is already assigned to an active tenancy' }, 409);
      if (error) return json({ error: error.message || 'Could not create room assignment' }, 400);
      return json({ assignment }, 201);
    }

    const roomAssignmentMatch = path.match(/^tenancy-room-assignments\/([^/]+)$/);
    if (roomAssignmentMatch && ['PATCH', 'DELETE'].includes(method)) {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage room assignments' }, 403);
      const assignmentId = roomAssignmentMatch[1];
      const { data: assignment } = await admin
        .from('tenancy_room_assignments')
        .select('id, room_id, tenancy_id, tenancies!inner(landlord_id)')
        .eq('id', assignmentId)
        .maybeSingle();
      if (!assignment) return json({ error: 'Room assignment not found' }, 404);
      if (assignment.tenancies?.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);

      if (method === 'DELETE') {
        const endedAt = new Date().toISOString();
        const { error } = await admin.from('tenancy_room_assignments').update({ ended_at: endedAt, updated_at: endedAt }).eq('id', assignmentId).is('ended_at', null);
        if (error) return json({ error: error.message }, 400);
        return json({ success: true });
      }

      const body = await request.json();
      if (body.room_id) {
        const { data: room } = await admin.from('rooms').select('id, property_id').eq('id', body.room_id).maybeSingle();
        const { data: tenancy } = await admin.from('tenancies').select('property_id, status, scope, end_date').eq('id', assignment.tenancy_id).maybeSingle();
        if (!room || !tenancy || room.property_id !== tenancy.property_id) return json({ error: 'Room and tenancy must belong to the same property' }, 400);
        if (tenancy.scope !== 'room' || tenancy.status !== 'active') return json({ error: 'Only active room-based tenancies can be reassigned' }, 409);
      }
      const updates = {};
      if (body.room_id) updates.room_id = body.room_id;
      if (body.ended_at !== undefined) updates.ended_at = body.ended_at || null;
      updates.updated_at = new Date().toISOString();
      const { data: updated, error } = await admin.from('tenancy_room_assignments').update(updates).eq('id', assignmentId).select().single();
      if (error?.code === '23505') return json({ error: 'Room is already assigned to an active tenancy' }, 409);
      if (error) return json({ error: error.message }, 400);
      return json({ assignment: updated });
    }

    const tenancyMatch = path.match(/^tenancies\/([^/]+)$/);
    if (tenancyMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage tenancies' }, 403);
      const tenancyId = tenancyMatch[1];
      const body = await request.json();
      const { data: existing, error: existingError } = await admin.from('tenancies').select('*').eq('id', tenancyId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Tenancy not found' }, 404);
      if (existing.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);

      const allowedStatuses = ['draft', 'active', 'ended', 'cancelled'];
      const updates = {};
      if (body.status !== undefined) {
        if (!allowedStatuses.includes(body.status)) return json({ error: 'Invalid tenancy status' }, 400);
        updates.status = body.status;
      }
      if (body.end_date !== undefined) updates.end_date = body.end_date || null;
      if (body.scope !== undefined) {
        const allowedScopes = ['standalone', 'flat_unit', 'building', 'room', 'whole_property'];
        if (!allowedScopes.includes(body.scope)) return json({ error: 'Invalid tenancy scope' }, 400);
        updates.scope = body.scope === 'whole_property' ? 'standalone' : body.scope;
      }
      if (body.tenancy_type !== undefined) updates.tenancy_type = body.tenancy_type;
      if (body.rent_amount !== undefined) {
        updates.rent_amount = body.rent_amount;
        const oldHistory = Array.isArray(existing.rent_change_history) ? existing.rent_change_history : [];
        updates.rent_change_history = [...oldHistory, {
          previous_amount: existing.rent_amount,
          new_amount: body.rent_amount,
          changed_at: new Date().toISOString(),
          changed_by: user.id,
        }];
      }
      if (body.rent_frequency !== undefined) updates.rent_frequency = body.rent_frequency;
      if (body.rent_due_day !== undefined) updates.rent_due_day = body.rent_due_day;
      updates.updated_at = new Date().toISOString();

      const { data: updated, error: updateError } = await admin.from('tenancies').update(updates).eq('id', tenancyId).select().single();
      if (updateError) return json({ error: updateError.message }, 400);

      if (updated.status === 'ended' || updated.status === 'cancelled' || (updated.end_date && updated.end_date < new Date().toISOString().slice(0, 10))) {
        await admin.from('tenancy_room_assignments').update({ ended_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq('tenancy_id', tenancyId).is('ended_at', null);
      }
      return json({ tenancy: updated });
    }

    if (tenancyMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage tenancies' }, 403);
      const tenancyId = tenancyMatch[1];
      const { data: existing, error: existingError } = await admin.from('tenancies').select('landlord_id').eq('id', tenancyId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Tenancy not found' }, 404);
      if (existing.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);

      const endedAt = new Date().toISOString();
      await admin.from('tenancy_room_assignments').update({ ended_at: endedAt, updated_at: endedAt }).eq('tenancy_id', tenancyId).is('ended_at', null);
      const { data, error } = await admin.from('tenancies').update({ status: 'ended', end_date: endedAt.slice(0, 10), updated_at: endedAt }).eq('id', tenancyId).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ success: true, tenancy: data });
    }

    // ===== PROPERTY LINKS =====
    if (path === 'property-links' && method === 'GET') {
      let query = admin.from('property_links').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        query = query.eq('user_id', user.id);
      } else {
        return json({ property_links: [] });
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      return json({ property_links: data });
    }

    if (path === 'property-links' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can save property links' }, 403);
      const body = await request.json();
      const { url, title, property_id } = body;
      if (!url) return json({ error: 'url required' }, 400);
      if (property_id) {
        const { data: property, error: propertyError } = await admin
          .from('properties')
          .select('id')
          .eq('id', property_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (propertyError) return json({ error: propertyError.message }, 500);
        if (!property) return json({ error: 'Property not found or not authorized' }, 403);
      }
      const { data, error } = await admin.from('property_links').insert({
        user_id: user.id,
        property_id: property_id || null,
        url,
        title: title || null,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ property_link: data }, 201);
    }

    // ===== APPLICATIONS =====
    if (path === 'applications' && method === 'GET') {
      let q = admin.from('applications').select('*, properties(address_line1, postcode), tenancies(start_date, end_date)').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ applications: [] });
        q = q.in('property_id', propertyIds);
      } else {
        q = q.eq('applicant_id', user.id);
      }
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      return json({ applications: data });
    }

    if (path === 'application-requirements' && method === 'GET') {
      const url = new URL(request.url);
      const tenancyId = url.searchParams.get('tenancy_id');
      const propertyId = url.searchParams.get('property_id');
      let query = admin.from('tenant_document_requirements').select('*').order('created_at', { ascending: true });
      if (profile?.role === 'landlord') {
        query = query.eq('landlord_id', user.id);
      } else {
        if (!tenancyId && !propertyId) return json({ requirements: [] });
        if (tenancyId) {
          const [{ data: occupancy, error: occupancyError }, { data: tenancy }] = await Promise.all([
            admin
            .from('tenancy_occupants')
            .select('id')
            .eq('tenancy_id', tenancyId)
            .eq('user_id', user.id)
            .maybeSingle(),
            admin
              .from('tenancies')
              .select('landlord_id')
              .eq('id', tenancyId)
              .maybeSingle(),
          ]);
          if (occupancyError) return json({ error: occupancyError.message }, 500);
          if (!occupancy) return json({ error: 'Not authorized for this tenancy' }, 403);
          query = query
            .eq('landlord_id', tenancy?.landlord_id)
            .or(`tenancy_id.is.null,tenancy_id.eq.${tenancyId}`);
        } else {
          const accessibleIds = await getTenantPropertyIds(admin, user.id);
          if (!accessibleIds.includes(propertyId)) return json({ error: 'Not authorized for this property' }, 403);
          const { data: property } = await admin
            .from('properties')
            .select('landlord_id')
            .eq('id', propertyId)
            .maybeSingle();
          if (!property?.landlord_id) return json({ requirements: [] });
          const { data: tenancies } = await admin
            .from('tenancies')
            .select('id')
            .eq('property_id', propertyId);
          const tenancyIds = (tenancies || []).map((tenancy) => tenancy.id);
          if (!tenancyIds.length) return json({ requirements: [] });
          const { data: occupancy } = await admin
            .from('tenancy_occupants')
            .select('tenancy_id')
            .eq('user_id', user.id)
            .in('tenancy_id', tenancyIds);
          const accessibleTenancyIds = new Set((occupancy || []).map((item) => item.tenancy_id));
          if (!accessibleTenancyIds.size) return json({ requirements: [] });
          query = query
            .eq('landlord_id', property.landlord_id)
            .or(`tenancy_id.is.null,tenancy_id.in.(${[...accessibleTenancyIds].join(',')})`);
        }
      }
      if (tenancyId && profile?.role === 'landlord') query = query.eq('tenancy_id', tenancyId);
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      return json({ requirements: data || [] });
    }

    if (path === 'application-requirements' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can configure application requirements' }, 403);
      const body = await request.json();
      const documentType = String(body.document_type || '').trim();
      if (!documentType) return json({ error: 'document_type is required' }, 400);
      const tenancyId = body.tenancy_id || null;
      if (tenancyId) {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id,landlord_id')
          .eq('id', tenancyId)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy) return json({ error: 'Tenancy not found or not authorized' }, 403);
      }
      const { data, error } = await admin.from('tenant_document_requirements').insert({
        landlord_id: user.id,
        tenancy_id: tenancyId,
        document_type: documentType,
        required: body.required !== false,
        instructions: body.instructions ? String(body.instructions).trim() : null,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ requirement: data }, 201);
    }

    const applicationRequirementMatch = path.match(/^application-requirements\/([^/]+)$/);
    if (applicationRequirementMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can remove application requirements' }, 403);
      const { data: existing, error: existingError } = await admin
        .from('tenant_document_requirements')
        .select('id')
        .eq('id', applicationRequirementMatch[1])
        .eq('landlord_id', user.id)
        .maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Requirement not found or not authorized' }, 404);
      const { error } = await admin.from('tenant_document_requirements').delete().eq('id', existing.id);
      if (error) return json({ error: error.message }, 500);
      return json({ success: true });
    }

    if (path === 'applications' && method === 'POST') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can submit applications' }, 403);
      const body = await request.json();
      const { property_id, applicant_email, applicant_name, rent_offer, move_in_date, message } = body;
      if (!property_id || !applicant_email) return json({ error: 'property_id and applicant_email required' }, 400);
      const submittedDocuments = Array.isArray(body.submitted_documents) ? body.submitted_documents : [];
      const { data: property } = await admin.from('properties').select('landlord_id').eq('id', property_id).maybeSingle();
      if (!property) return json({ error: 'Property not found' }, 404);
      const { data: requirementRows } = await admin
        .from('tenant_document_requirements')
        .select('tenancy_id,document_type,required,instructions')
        .eq('landlord_id', property.landlord_id);
      const requirements = (requirementRows || []).filter((requirement) =>
        requirement.tenancy_id == null || requirement.tenancy_id === body.tenancy_id
      );
      const missing = (requirements || [])
        .filter((requirement) => requirement.required)
        .filter((requirement) => !submittedDocuments.some((document) => normalizeEmail(document.document_type || '') === normalizeEmail(requirement.document_type)));
      if (missing.length) {
        return json({ error: 'Required application documents are missing', missing: missing.map((item) => item.document_type) }, 400);
      }
      const { data, error } = await admin.from('applications').insert({
        property_id,
        applicant_id: user.id,
        applicant_email,
        applicant_name: applicant_name || null,
        rent_offer: rent_offer || null,
        move_in_date: move_in_date || null,
        message: message || null,
        document_requirements: requirements || [],
        submitted_documents: submittedDocuments,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ application: data }, 201);
    }

    const applicationMatch = path.match(/^applications\/([^/]+)$/);
    if (applicationMatch && method === 'PATCH') {
      const applicationId = applicationMatch[1];
      const body = await request.json();
      const { data: existing, error: existingError } = await admin.from('applications').select('*').eq('id', applicationId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Application not found' }, 404);
      const property = await admin.from('properties').select('landlord_id').eq('id', existing.property_id).maybeSingle();
      const isLandlord = property?.data?.landlord_id === user.id;
      const isApplicant = existing.applicant_id === user.id;
      if (!isLandlord && !isApplicant) return json({ error: 'Not authorized' }, 403);
      const changes = {};
      if (body.status && isLandlord) {
        if (!['submitted', 'reviewing', 'approved', 'declined'].includes(body.status)) {
          return json({ error: 'Invalid application status' }, 400);
        }
        if (body.status === 'declined' && !String(body.rejection_reason || '').trim()) {
          return json({ error: 'A rejection reason is required' }, 400);
        }
        changes.status = body.status;
        if (body.rejection_reason !== undefined) changes.rejection_reason = String(body.rejection_reason).trim();
      }
      if (body.message && isApplicant) changes.message = body.message;
      const { data, error } = await admin.from('applications').update(changes).eq('id', applicationId).select().single();
      if (error) return json({ error: error.message }, 400);
      if (isLandlord && body.status) {
        await createNotification(admin, {
          userId: existing.applicant_id,
          type: 'application_status_updated',
          message: `Your application status was updated to ${body.status}.`,
          eventKey: `application_status:${applicationId}:${body.status}`,
          data: { application_id: applicationId, property_id: existing.property_id },
        });
      }
      return json({ application: data });
    }

    // ===== MESSAGES =====
    if (path === 'messages' && method === 'GET') {
      const url = new URL(request.url);
      const tenancyId = url.searchParams.get('tenancy_id');
      if (!tenancyId) return json({ error: 'tenancy_id required' }, 400);
      let authorized = false;
      if (profile?.role === 'landlord') {
        const { data: tenancy } = await admin.from('tenancies').select('id').eq('id', tenancyId).eq('landlord_id', user.id).maybeSingle();
        authorized = !!tenancy;
      } else {
        const { data: occupant } = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancyId).eq('user_id', user.id).maybeSingle();
        if (!occupant) authorized = false;
        else {
          const { data: tenancy } = await admin.from('tenancies').select('status,end_date').eq('id', tenancyId).maybeSingle();
          authorized = tenancyIsActive(tenancy);
        }
      }
      if (!authorized) return json({ error: 'Not authorized for this tenancy' }, 403);
      const query = admin
        .from('messages')
        .select('*, sender:sender_id(id, name, email), recipient:recipient_id(id, name, email)')
        .eq('tenancy_id', tenancyId)
        .order('created_at', { ascending: true });
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      await admin
        .from('messages')
        .update({ read_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq('tenancy_id', tenancyId)
        .eq('recipient_id', user.id)
        .is('read_at', null);
      return json({
        messages: (data || []).map((message) => ({
          ...message,
          sender_name: message.sender?.name || message.sender?.email || null,
          recipient_name: message.recipient?.name || message.recipient?.email || null,
        })),
      });
    }

    const messageMatch = path.match(/^messages\/([^/]+)$/);
    if (messageMatch && method === 'PATCH') {
      const messageId = messageMatch[1];
      const body = await request.json();
      const { data: existing, error: existingError } = await admin.from('messages').select('id, recipient_id, tenancy_id').eq('id', messageId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing || existing.recipient_id !== user.id) return json({ error: 'Not authorized to update this message' }, 403);
      if (profile?.role === 'tenant') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', existing.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', existing.tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant || !tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
      } else if (profile?.role === 'landlord') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id')
          .eq('id', existing.tenancy_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy) return json({ error: 'Not authorized for this tenancy' }, 403);
      } else {
        return json({ error: 'Not authorized to update this message' }, 403);
      }
      const updates = body.read === true
        ? { read_at: new Date().toISOString(), updated_at: new Date().toISOString() }
        : body.read === false
          ? { read_at: null, updated_at: new Date().toISOString() }
          : {};
      const { data, error } = await admin.from('messages').update(updates).eq('id', messageId).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ message: data });
    }

    if (path === 'messages' && method === 'POST') {
      const body = await request.json();
      const { tenancy_id, recipient_id, content, attachment_urls = [], maintenance_request_id = null, inspection_id = null } = body;
      if (!tenancy_id || !content) return json({ error: 'tenancy_id and content required' }, 400);
      const { data: tenancy } = await admin
        .from('tenancies')
        .select('id, property_id, landlord_id, tenant_id, status, end_date')
        .eq('id', tenancy_id)
        .maybeSingle();
      if (!tenancy) return json({ error: 'Tenancy not found' }, 404);
      let authorizedRecipient = false;
      if (profile?.role === 'landlord') {
        authorizedRecipient = tenancy.landlord_id === user.id;
      } else {
        const { data: occupant } = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy_id).eq('user_id', user.id).maybeSingle();
        authorizedRecipient = !!occupant && tenancyIsActive(tenancy);
      }
      if (!authorizedRecipient) return json({ error: 'Not authorized for this tenancy' }, 403);

      const resolvedRecipient = recipient_id || (profile?.role === 'landlord'
        ? tenancy.tenant_id
        : tenancy.landlord_id);
      if (!resolvedRecipient) return json({ error: 'Conversation recipient could not be identified' }, 400);
      const validRecipient = profile?.role === 'landlord'
        ? await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy_id).eq('user_id', resolvedRecipient).maybeSingle()
        : resolvedRecipient === tenancy.landlord_id
          ? { data: { id: resolvedRecipient } }
          : { data: null };
      if (!validRecipient.data) return json({ error: 'Recipient is not associated with this tenancy' }, 403);

      const { data, error } = await admin.from('messages').insert({
        property_id: tenancy.property_id,
        tenancy_id,
        sender_id: user.id,
        recipient_id: resolvedRecipient,
        content,
        conversation_key: tenancy_id,
        attachment_urls: Array.isArray(attachment_urls) ? attachment_urls : [],
        maintenance_request_id,
        inspection_id,
      }).select('*, sender:sender_id(id, name, email), recipient:recipient_id(id, name, email)').single();
      if (error) return json({ error: error.message }, 400);
      await createNotification(admin, {
        userId: resolvedRecipient,
        type: 'message_received',
        message: `${profile?.name || user.email} sent you a message.`,
        eventKey: `message_received:${data.id}`,
        data: { message_id: data.id, tenancy_id, sender_id: user.id },
      });
      return json({
        message: {
          ...data,
          sender_name: data.sender?.name || data.sender?.email || null,
          recipient_name: data.recipient?.name || data.recipient?.email || null,
        },
      }, 201);
    }

    // ===== PAYMENTS =====
    if (path === 'payments' && method === 'GET') {
      let query = admin.from('payments').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        query = query.eq('landlord_id', user.id);
      } else {
        const { data: occupancy } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ payments: [] });
        const { data: activeTenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeTenancyIds = (activeTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ payments: [] });
        query = query.eq('payer_id', user.id).in('tenancy_id', activeTenancyIds);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      return json({ payments: data });
    }

    if (path === 'payments' && method === 'POST') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can submit payment evidence' }, 403);
      const body = await request.json();
      const { tenancy_id, landlord_id, amount, payment_date, reference, proof_text, proof_path, rent_period, idempotency_key } = body;
      if (!tenancy_id || !amount) return json({ error: 'tenancy_id and amount required' }, 400);
      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0) return json({ error: 'Payment amount must be greater than zero' }, 400);
      const { data: linkedTenancy } = await admin
        .from('tenancies')
        .select('id, landlord_id, tenant_id, status, end_date')
        .eq('id', tenancy_id)
        .maybeSingle();
      if (!linkedTenancy) return json({ error: 'Tenancy not found' }, 404);
      if (!tenancyIsActive(linkedTenancy)) return json({ error: 'Payments cannot be submitted for an inactive tenancy' }, 403);
      const { data: occupied } = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy_id).eq('user_id', user.id).maybeSingle();
      if (linkedTenancy.tenant_id !== user.id && !occupied) return json({ error: 'Not authorized for this tenancy' }, 403);
      if (landlord_id && landlord_id !== linkedTenancy.landlord_id) return json({ error: 'Invalid landlord for this tenancy' }, 400);
      let validatedProofPath = null;
      if (proof_path) {
        try {
          [validatedProofPath] = validateOwnedStorageReferences(user.id, 'property-evidence', [proof_path]);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      if (idempotency_key) {
        const { data: duplicate } = await admin
          .from('payments')
          .select('*')
          .eq('payer_id', user.id)
          .eq('idempotency_key', idempotency_key)
          .maybeSingle();
        if (duplicate) return json({ payment: duplicate, duplicate: true });
      }
      let normalizedRentPeriod = null;
      if (rent_period) {
        const rentPeriodDate = new Date(`${String(rent_period).slice(0, 7)}-01T00:00:00`);
        if (!Number.isNaN(rentPeriodDate.getTime())) {
          normalizedRentPeriod = rentPeriodDate.toISOString().slice(0, 10);
        }
      }
      const extracted = await extractPaymentProof(proof_text || '');
      const { data, error } = await admin.from('payments').insert({
        tenancy_id,
        payer_id: user.id,
        landlord_id: linkedTenancy.landlord_id,
        amount: numericAmount,
        payment_date: payment_date || (extracted?.date || new Date().toISOString().slice(0, 10)),
        reference: reference || extracted?.reference || null,
        proof_text: proof_text || null,
        proof_path: validatedProofPath,
        rent_period: normalizedRentPeriod,
        idempotency_key: idempotency_key || null,
        status: 'pending',
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ payment: data, extracted });
    }

    const paymentMatch = path.match(/^payments\/([^/]+)$/);
    if (paymentMatch && method === 'PATCH') {
      const paymentId = paymentMatch[1];
      const body = await request.json();
      const { data: payment } = await admin.from('payments').select('*').eq('id', paymentId).maybeSingle();
      if (!payment) return json({ error: 'Payment not found' }, 404);
      if (payment.landlord_id !== user.id && payment.payer_id !== user.id) return json({ error: 'Not authorized' }, 403);
      if (profile?.role === 'tenant') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', payment.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', payment.tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      if (profile?.role === 'landlord' && tenancy_id) {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id, landlord_id, property_id, building_id')
          .eq('id', tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy || tenancy.landlord_id !== user.id) {
          return json({ error: 'Tenancy not found or not authorized' }, 403);
        }
        if (property_id && tenancy.property_id !== property_id) {
          if (!tenancy.building_id) return json({ error: 'Document property does not match the tenancy' }, 400);
          const { data: property, error: propertyError } = await admin
            .from('properties')
            .select('id, building_id')
            .eq('id', property_id)
            .maybeSingle();
          if (propertyError) return json({ error: propertyError.message }, 500);
          if (!property || property.building_id !== tenancy.building_id) {
            return json({ error: 'Document property does not match the tenancy building' }, 400);
          }
        }
      }
      if (body.status === 'approved' && payment.landlord_id !== user.id) {
        return json({ error: 'Only the landlord can approve a payment' }, 403);
      }
      if (body.status === 'rejected' && payment.landlord_id !== user.id) {
        return json({ error: 'Only the landlord can reject a payment' }, 403);
      }
      if (body.status === 'rejected' && !String(body.rejection_reason || '').trim()) {
        return json({ error: 'A rejection reason is required' }, 400);
      }
      if (body.status === 'cancelled' && payment.payer_id !== user.id) {
        return json({ error: 'Only the payer can cancel a payment' }, 403);
      }
      if (body.status === 'pending') return json({ error: 'Payments cannot be reset to pending' }, 400);
      if (body.status && !['approved', 'rejected', 'cancelled'].includes(body.status)) {
        return json({ error: 'Invalid payment status' }, 400);
      }
      if (body.status
        && payment.status !== 'pending'
        && !(body.status === 'approved' && payment.status === 'approved')) {
        return json({ error: 'Only pending payments can be reviewed or cancelled' }, 409);
      }
      let updated = payment;
      if (body.status && payment.status === 'pending') {
        const updates = { status: body.status };
        if (body.status === 'rejected') updates.rejection_reason = String(body.rejection_reason).trim();
        if (body.status === 'approved' && payment.landlord_id === user.id) {
          updates.approved_at = new Date().toISOString();
          updates.approved_by = user.id;
        }
        const { data: transitioned, error } = await admin
          .from('payments')
          .update(updates)
          .eq('id', paymentId)
          .eq('status', 'pending')
          .select()
          .maybeSingle();
        if (error) return json({ error: error.message }, 400);
        if (!transitioned) {
          const { data: latest, error: latestError } = await admin.from('payments').select('*').eq('id', paymentId).maybeSingle();
          if (latestError) return json({ error: latestError.message }, 500);
          if (body.status !== 'approved' || latest?.status !== 'approved') {
            return json({ error: 'Payment status changed. Refresh and try again.' }, 409);
          }
          updated = latest;
        } else {
          updated = transitioned;
        }
      } else if (body.status && !(body.status === 'approved' && payment.status === 'approved')) {
        return json({ error: 'Only pending payments can be reviewed or cancelled' }, 409);
      }
      if (payment.payer_id) {
        await createNotification(admin, {
          userId: payment.payer_id,
          type: 'payment_status_updated',
          message: `Payment status updated to ${updated.status}.`,
          eventKey: `payment_status:${payment.id}:${updated.status}`,
          data: { payment_id: payment.id, tenancy_id: payment.tenancy_id },
        });
      }
      if (body.status === 'approved' && payment.tenancy_id) {
        const { data: tenantProfile } = await admin.from('profiles').select('*').eq('id', payment.payer_id).maybeSingle();
        const { data: landlordProfile } = await admin.from('profiles').select('*').eq('id', payment.landlord_id).maybeSingle();
        let { data: receipt, error: receiptError } = await admin
          .from('receipts')
          .select('*')
          .eq('payment_id', payment.id)
          .maybeSingle();
        if (receiptError) return json({ error: receiptError.message }, 500);
        if (!receipt) {
          const receiptRecord = {
            payment_id: payment.id,
            tenancy_id: payment.tenancy_id,
            issuer_id: payment.landlord_id,
            recipient_id: payment.payer_id,
            amount: payment.amount,
            date: payment.payment_date || new Date().toISOString().slice(0, 10),
            metadata: { reference: payment.reference },
          };
          const inserted = await admin.from('receipts').insert(receiptRecord).select().single();
          receipt = inserted.data;
          receiptError = inserted.error;
          if (receiptError?.code === '23505') {
            const existing = await admin.from('receipts').select('*').eq('payment_id', payment.id).maybeSingle();
            receipt = existing.data;
            receiptError = existing.error;
          }
        }
        if (receiptError) return json({ error: receiptError.message }, 500);
        if (receipt && !receipt.file_path) {
          const pdfBuffer = await createPdfReceiptBuffer({ receipt, payment, landlord: landlordProfile, tenant: tenantProfile });
          const filePath = `receipts/${receipt.id}.pdf`;
          const { error: uploadError } = await admin.storage.from('receipts').upload(filePath, pdfBuffer, {
            contentType: 'application/pdf',
            upsert: true,
          });
          if (uploadError) return json({ error: `Receipt PDF upload failed: ${uploadError.message}` }, 500);
          const { error: receiptFileError } = await admin
            .from('receipts')
            .update({ file_path: filePath, pdf_url: null })
            .eq('id', receipt.id);
          if (receiptFileError) return json({ error: `Receipt file reference could not be saved: ${receiptFileError.message}` }, 500);
        }
      }
      return json({ payment: updated });
    }

    // ===== RECEIPTS =====
    if (path === 'receipts' && method === 'GET') {
      let query = admin.from('receipts').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') query = query.eq('issuer_id', user.id);
      else query = query.eq('recipient_id', user.id);
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const receipts = await Promise.all((data || []).map(async (receipt) => {
        if (!receipt.file_path) return receipt;
        const { bucket, objectPath } = parseSupabaseStorageReference('receipts', receipt.file_path);
        const segments = objectPath.split('/');
        const filename = segments[1] || '';
        if (bucket !== 'receipts'
          || segments.length !== 2
          || !(filename.startsWith(`${receipt.id}-`) || filename === `${receipt.id}.pdf`)) {
          throw new Error(`Receipt file reference is invalid: ${receipt.id}`);
        }
        return {
          ...receipt,
          pdf_url: await createAuthorizedStorageUrl(admin, 'receipts', objectPath, 60 * 15, 'receipts'),
        };
      }));
      return json({ receipts });
    }

    // ===== REFERENCES =====
    if (path === 'references' && method === 'GET') {
      const { data, error } = await admin.from('references').select('*').order('created_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);
      return json({ references: data });
    }

    if (path === 'references' && method === 'POST') {
      const body = await request.json();
      const { application_id, provider_email, provider_name, reference_text } = body;
      if (!application_id || !provider_email) return json({ error: 'application_id and provider_email required' }, 400);
      const { data, error } = await admin.from('references').insert({
        application_id,
        requester_id: user.id,
        provider_email,
        provider_name: provider_name || null,
        reference_text: reference_text || null,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ reference: data }, 201);
    }

    const referenceMatch = path.match(/^references\/([^/]+)$/);
    if (referenceMatch && method === 'PATCH') {
      const referenceId = referenceMatch[1];
      const body = await request.json();
      const { data: existing, error: exErr } = await admin.from('references').select('*').eq('id', referenceId).maybeSingle();
      if (exErr) return json({ error: exErr.message }, 500);
      if (!existing) return json({ error: 'Reference not found' }, 404);
      if (existing.requester_id !== user.id) return json({ error: 'Not authorized' }, 403);
      const { data, error } = await admin.from('references').update({
        status: body.status || existing.status,
        reference_text: body.reference_text || existing.reference_text,
        updated_at: new Date().toISOString(),
      }).eq('id', referenceId).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ reference: data });
    }

    // ===== DOCUMENTS =====
    if (path === 'documents' && method === 'GET') {
      let query = admin.from('documents').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ documents: [] });
        query = query.in('property_id', propertyIds);
      } else {
        const propertyIds = await getTenantPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ documents: [] });
        const { data: occupancy } = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy?.map((item) => item.tenancy_id) || []).filter(Boolean))];
        if (tenancyIds.length === 0) return json({ documents: [] });
        const { data: activeTenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeTenancyIds = (activeTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ documents: [] });
        query = query
          .in('property_id', propertyIds)
          .eq('shared_with_tenant', true)
          .or(`tenancy_id.is.null,tenancy_id.in.(${activeTenancyIds.join(',')})`);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const documents = await Promise.all((data || []).map(async (document) => ({
        ...document,
        file_url: document.file_path || document.file_url
          ? await createAuthorizedStorageUrl(admin, 'documents', document.file_path || document.file_url, 900, document.user_id || [])
          : null,
      })));
      return json({ documents });
    }

    if (path === 'documents' && method === 'POST') {
      const body = await request.json();
      const { name, document_type, property_id, tenancy_id, file_url, file_path, description, shared_with_tenant = false } = body;
      if (!name) return json({ error: 'name required' }, 400);
      let documentPath = null;
      if (file_path || file_url) {
        try {
          [documentPath] = validateOwnedStorageReferences(user.id, 'documents', [file_path || file_url]);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      const signedDocumentUrl = documentPath
        ? await createAuthorizedStorageUrl(admin, 'documents', documentPath, 900, user.id)
        : null;
      if (property_id) {
        const allowed = profile?.role === 'landlord'
          ? (await getUserPropertyIds(admin, user.id)).includes(property_id)
          : (await getTenantPropertyIds(admin, user.id)).includes(property_id);
        if (!allowed) return json({ error: 'Not authorized for this property' }, 403);
      }
      if (profile?.role === 'tenant') {
        if (!tenancy_id) return json({ error: 'Tenant document submissions require an active tenancy_id' }, 400);
        const { data: tenancy } = await admin
          .from('tenancies')
          .select('id, property_id, status, end_date')
          .eq('id', tenancy_id)
          .maybeSingle();
        if (!tenancy || !tenancyIsActive(tenancy) || (property_id && tenancy.property_id !== property_id)) {
          return json({ error: 'Not authorized for this active tenancy' }, 403);
        }
        const { data: occupant } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      const { data, error } = await admin.from('documents').insert({
        user_id: user.id,
        name,
        document_type: document_type || null,
        property_id: property_id || null,
        tenancy_id: tenancy_id || null,
        file_url: null,
        file_path: documentPath,
        description: description || null,
        shared_with_tenant: profile?.role === 'landlord' ? !!shared_with_tenant : false,
        review_status: profile?.role === 'tenant' ? 'pending_review' : 'approved',
        shared_at: profile?.role === 'landlord' && shared_with_tenant ? new Date().toISOString() : null,
        shared_by: profile?.role === 'landlord' && shared_with_tenant ? user.id : null,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({
        document: {
          ...data,
          file_url: signedDocumentUrl,
        },
      }, 201);
    }

    if (path === 'documents/extract' && method === 'POST') {
      const body = await request.json();
      const { document_type, raw_text } = body;
      if (!raw_text) return json({ error: 'raw_text required' }, 400);
      const metadata = await aiExtractDocumentMetadata(document_type || 'generic', raw_text);
      return json({ metadata });
    }

    const documentMatch = path.match(/^documents\/([^/]+)$/);
    if (documentMatch && ['PATCH', 'DELETE'].includes(method)) {
      const documentId = documentMatch[1];
      const { data: existing, error: existingError } = await admin.from('documents').select('*').eq('id', documentId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Document not found' }, 404);
      const isLandlordOwner = profile?.role === 'landlord' && (
        (await getUserPropertyIds(admin, user.id)).includes(existing.property_id)
        || (existing.user_id === user.id)
      );
      const isTenantOwner = profile?.role === 'tenant' && existing.user_id === user.id;
      if (!isLandlordOwner && !isTenantOwner) return json({ error: 'Not authorized for this document' }, 403);

      if (method === 'DELETE') {
        if (profile?.role === 'tenant' && existing.review_status === 'approved') {
          return json({ error: 'Approved tenant documents must be replaced, not deleted' }, 409);
        }
        const { error: deleteError } = await admin.from('documents').delete().eq('id', documentId);
        if (deleteError) return json({ error: deleteError.message }, 500);
        return json({ success: true });
      }

      const body = await request.json();
      if (profile?.role === 'landlord') {
        const allowedStatuses = ['pending_review', 'approved', 'rejected', 'replacement_requested'];
        if (body.review_status !== undefined && !allowedStatuses.includes(body.review_status)) {
          return json({ error: 'Invalid document review status' }, 400);
        }
        if (body.review_status === 'rejected' && !String(body.review_comment || '').trim()) {
          return json({ error: 'A review comment is required when rejecting a document' }, 400);
        }
        if (body.review_status === 'replacement_requested' && !String(body.review_comment || '').trim()) {
          return json({ error: 'A replacement request comment is required' }, 400);
        }
        const updates = {};
        if (body.review_status !== undefined) updates.review_status = body.review_status;
        if (body.review_comment !== undefined) updates.review_comment = String(body.review_comment).trim();
        if (body.shared_with_tenant !== undefined) {
          updates.shared_with_tenant = !!body.shared_with_tenant && body.review_status !== 'rejected';
          updates.shared_at = updates.shared_with_tenant ? new Date().toISOString() : null;
          updates.shared_by = updates.shared_with_tenant ? user.id : null;
        }
        if (body.review_status !== undefined) {
          updates.reviewed_by = user.id;
          updates.reviewed_at = new Date().toISOString();
          updates.replacement_requested_at = body.review_status === 'replacement_requested' ? new Date().toISOString() : null;
        }
        const { data, error } = await admin.from('documents').update(updates).eq('id', documentId).select().single();
        if (error) return json({ error: error.message }, 500);
        if (body.review_status !== undefined) {
          const tenancyId = existing.tenancy_id;
          if (tenancyId) {
            const { data: occupants } = await admin
              .from('tenancy_occupants')
              .select('user_id')
              .eq('tenancy_id', tenancyId)
              .not('user_id', 'is', null);
            for (const occupant of occupants || []) {
              await createNotification(admin, {
                userId: occupant.user_id,
                type: 'document_review_updated',
                message: `A document was updated to ${body.review_status}.${body.review_comment ? ` ${body.review_comment}` : ''}`,
                eventKey: `document_review:${documentId}:${body.review_status}`,
                data: { document_id: documentId, tenancy_id: tenancyId },
              });
            }
          }
        }
        return json({ document: data });
      }

      if (body.file_path) {
        let replacementPath;
        try {
          [replacementPath] = validateOwnedStorageReferences(user.id, 'documents', [body.file_path]);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        const currentVersion = Number(existing.version || 1);
        const { error: versionError } = await admin.from('document_versions').insert({
          document_id: documentId,
          version_number: currentVersion,
          file_path: existing.file_path || existing.file_url || null,
          replaced_by: user.id,
          replaced_at: new Date().toISOString(),
        });
        if (versionError) return json({ error: versionError.message }, 500);
        const updates = {
          file_path: replacementPath,
          file_url: null,
          review_status: 'pending_review',
          review_comment: null,
          reviewed_by: null,
          reviewed_at: null,
          replacement_requested_at: null,
          shared_with_tenant: false,
          shared_at: null,
          shared_by: null,
        };
        const { data, error } = await admin.from('documents').update(updates).eq('id', documentId).select().single();
        if (error) return json({ error: error.message }, 500);
        return json({ document: data });
      }
      return json({ error: 'No document fields provided' }, 400);
    }

    // ===== MAINTENANCE =====
    if (path === 'maintenance' && method === 'GET') {
      let query = admin.from('maintenance_requests').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ maintenance_requests: [] });
        query = query.in('property_id', propertyIds);
      } else {
        const propertyIds = await getTenantPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ maintenance_requests: [] });
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ maintenance_requests: [] });
        const { data: linkedTenancies, error: tenancyError } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const activeTenancyIds = (linkedTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ maintenance_requests: [] });
        query = query.in('property_id', propertyIds).in('tenancy_id', activeTenancyIds).eq('created_by', user.id);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const propertyIds = [...new Set((data || []).map((item) => item.property_id).filter(Boolean))];
      const { data: propertyOwners, error: propertyOwnersError } = propertyIds.length
        ? await admin.from('properties').select('id, landlord_id').in('id', propertyIds)
        : { data: [], error: null };
      if (propertyOwnersError) return json({ error: propertyOwnersError.message }, 500);
      const landlordByProperty = new Map((propertyOwners || []).map((property) => [property.id, property.landlord_id]));
      const maintenanceRequests = await Promise.all((data || []).map(async (requestRecord) => ({
        ...requestRecord,
        photo_urls: await signStorageReferences(admin, 'maintenance', requestRecord.photo_urls || [], 900, [
          requestRecord.created_by,
          landlordByProperty.get(requestRecord.property_id),
        ].filter(Boolean)),
      })));
      const maintenanceIds = maintenanceRequests.map((item) => item.id).filter(Boolean);
      const { data: updateRows } = maintenanceIds.length
        ? await admin.from('maintenance_updates').select('*').in('maintenance_request_id', maintenanceIds).order('created_at', { ascending: true })
        : { data: [] };
      const updatesByRequest = new Map();
      for (const update of updateRows || []) {
        const list = updatesByRequest.get(update.maintenance_request_id) || [];
        list.push(update);
        updatesByRequest.set(update.maintenance_request_id, list);
      }
      return json({
        maintenance_requests: maintenanceRequests.map((item) => ({
          ...item,
          updates: updatesByRequest.get(item.id) || [],
        })),
      });
    }

    if (path === 'maintenance' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, title, description, photo_urls } = body;
      if (!property_id || !title) return json({ error: 'property_id and title required' }, 400);
      if (profile?.role === 'landlord') {
        if (!(await getUserPropertyIds(admin, user.id)).includes(property_id)) {
          return json({ error: 'Not authorized for this property' }, 403);
        }
        if (tenancy_id) {
          const { data: tenancy } = await admin
            .from('tenancies')
            .select('id, property_id, building_id, scope, landlord_id, status, end_date')
            .eq('id', tenancy_id)
            .maybeSingle();
          if (!tenancy || !(await tenancyCoversProperty(admin, tenancy, property_id)) || tenancy.landlord_id !== user.id) {
            return json({ error: 'Tenancy does not belong to this property or landlord' }, 403);
          }
        }
      } else {
        if (!tenancy_id) return json({ error: 'An active tenancy_id is required for tenant maintenance requests' }, 400);
        const { data: tenancy } = await admin
          .from('tenancies')
          .select('id, property_id, building_id, scope, landlord_id, status, end_date')
          .eq('id', tenancy_id)
          .maybeSingle();
        if (!tenancy || !tenancyIsActive(tenancy) || !(await tenancyCoversProperty(admin, tenancy, property_id))) {
          return json({ error: 'An active tenancy for this property is required' }, 403);
        }
        const { data: occupant } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      let photoPaths;
      try {
        photoPaths = validateOwnedStorageReferences(user.id, 'maintenance', photo_urls ?? []);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      const signedPhotoUrls = await signStorageReferences(admin, 'maintenance', photoPaths, 900, user.id);
      const { data, error } = await admin.from('maintenance_requests').insert({
        property_id,
        tenancy_id: tenancy_id || null,
        created_by: user.id,
        title,
        description: description || null,
        photo_urls: photoPaths,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      await createNotification(admin, {
        userId: profile?.role === 'landlord' ? user.id : (await admin.from('properties').select('landlord_id').eq('id', property_id).maybeSingle()).data?.landlord_id,
        type: 'maintenance_request_created',
        message: `New maintenance request: ${title}`,
        eventKey: `maintenance_created:${data.id}`,
        data: { maintenance_id: data.id, property_id },
      });
      return json({
        maintenance_request: {
          ...data,
          photo_urls: signedPhotoUrls,
        },
      }, 201);
    }

    const maintenanceUpdateMatch = path.match(/^maintenance\/([^/]+)\/updates$/);
    if (maintenanceUpdateMatch && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can add maintenance updates' }, 403);
      const maintenanceId = maintenanceUpdateMatch[1];
      const body = await request.json();
      const message = String(body.message || '').trim();
      if (!message) return json({ error: 'Update message required' }, 400);
      const { data: existing, error: existingError } = await admin
        .from('maintenance_requests')
        .select('id, property_id, tenancy_id, status')
        .eq('id', maintenanceId)
        .maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Maintenance request not found' }, 404);
      const owned = (await getUserPropertyIds(admin, user.id)).includes(existing.property_id);
      if (!owned) return json({ error: 'Not authorized' }, 403);
      const nextStatus = body.status || existing.status;
      const { data: update, error: updateError } = await admin.from('maintenance_updates').insert({
        maintenance_request_id: maintenanceId,
        author_id: user.id,
        message,
        status: nextStatus,
      }).select().single();
      if (updateError) return json({ error: updateError.message }, 500);
      await admin.from('maintenance_requests').update({
        status: nextStatus,
        updated_at: new Date().toISOString(),
      }).eq('id', maintenanceId);
      if (existing.tenancy_id) {
        const { data: occupants } = await admin
          .from('tenancy_occupants')
          .select('user_id')
          .eq('tenancy_id', existing.tenancy_id)
          .not('user_id', 'is', null);
        for (const occupant of occupants || []) {
          await createNotification(admin, {
            userId: occupant.user_id,
            type: 'maintenance_status_updated',
            message: `Landlord maintenance update: ${message}`,
            eventKey: `maintenance_update:${update.id}:${occupant.user_id}`,
            data: { maintenance_id: maintenanceId, property_id: existing.property_id },
          });
        }
      }
      return json({ update }, 201);
    }

    const maintenanceMatch = path.match(/^maintenance\/([^/]+)$/);
    if (maintenanceMatch && method === 'PATCH') {
      const maintenanceId = maintenanceMatch[1];
      const body = await request.json();
      const { data: existing, error: exErr } = await admin.from('maintenance_requests').select('*').eq('id', maintenanceId).maybeSingle();
      if (exErr) return json({ error: exErr.message }, 500);
      if (!existing) return json({ error: 'Maintenance request not found' }, 404);
      if (profile?.role === 'landlord') {
        const owned = (await getUserPropertyIds(admin, user.id)).includes(existing.property_id);
        if (!owned) return json({ error: 'Not authorized' }, 403);
        if (body.photo_urls !== undefined) {
          try {
            body.photo_urls = validateOwnedStorageReferences(user.id, 'maintenance', body.photo_urls);
          } catch (error) {
            return json({ error: error.message }, 400);
          }
        }
      } else {
        if (existing.created_by !== user.id) return json({ error: 'Not authorized' }, 403);
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', existing.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', existing.tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
        if (body.status !== undefined || body.title !== undefined || body.description !== undefined || body.photo_urls !== undefined) {
          return json({ error: 'Tenants cannot modify maintenance request fields or resolve requests' }, 403);
        }
      }
      const updates = {
        status: body.status || existing.status,
        title: body.title || existing.title,
        description: body.description || existing.description,
        photo_urls: body.photo_urls || existing.photo_urls,
        updated_at: new Date().toISOString(),
      };
      const { data, error } = await admin.from('maintenance_requests').update(updates).eq('id', maintenanceId).select().single();
      if (error) return json({ error: error.message }, 400);
      await createNotification(admin, {
        userId: existing.created_by,
        type: 'maintenance_status_updated',
        message: `Maintenance status updated to ${updates.status || existing.status}.`,
        eventKey: `maintenance_status:${data.id}:${updates.status || existing.status}`,
        data: { maintenance_id: data.id, property_id: existing.property_id },
      });
      return json({ maintenance_request: data });
    }

    // ===== USER SETTINGS =====
    if (path === 'user/settings' && method === 'GET') {
      const { data, error } = await admin.from('user_settings').select('*').eq('user_id', user.id).maybeSingle();
      if (error) return json({ error: error.message }, 500);
      return json({ user_settings: data || {} });
    }

    if (path === 'user/settings' && method === 'PATCH') {
      const body = await request.json();
      const { data, error } = await admin.from('user_settings').upsert({
        user_id: user.id,
        language: body.language || undefined,
        currency: body.currency || undefined,
        theme: body.theme || undefined,
        email_notifications: body.email_notifications,
        in_app_notifications: body.in_app_notifications,
        timezone: body.timezone,
        allow_employer_reference: body.allow_employer_reference,
        allow_previous_landlord_reference: body.allow_previous_landlord_reference,
        allow_certificate_uploads: body.allow_certificate_uploads,
        require_payment_proof: body.require_payment_proof,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' }).select().maybeSingle();
      if (error) return json({ error: error.message }, 400);
      return json({ user_settings: data });
    }

    if (path === 'tenant/inventories' && method === 'GET') {
      if (profile?.role !== 'tenant') return json({ error: 'Tenant access required' }, 403);
      const { data: occupants, error: occupantError } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id')
        .eq('user_id', user.id);
      if (occupantError) return json({ error: occupantError.message }, 500);
      const tenancyIds = [...new Set((occupants || []).map((occupant) => occupant.tenancy_id).filter(Boolean))];
      if (!tenancyIds.length) return json({ inventories: [] });
      const { data: activeTenancies } = await admin
        .from('tenancies')
        .select('id,status,end_date')
        .in('id', tenancyIds);
      const activeTenancyIds = (activeTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
      if (!activeTenancyIds.length) return json({ inventories: [] });

      const { data: shares, error: shareError } = await admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, shared_at, receipt_acknowledged_at, receipt_acknowledged_version, tenant_position, tenant_position_at, tenant_position_version')
        .in('tenancy_id', activeTenancyIds)
        .order('shared_at', { ascending: false });
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares?.length) return json({ inventories: [] });

      const inventoryIds = [...new Set(shares.map((share) => share.inventory_id))];
      const { data: inventories, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id, tenancy_id, created_by, photos_json, ai_inventory_json, created_at')
        .in('id', inventoryIds);
      if (inventoryError) return json({ error: inventoryError.message }, 500);

      const { data: comments, error: commentsError } = await admin
        .from('inventory_comments')
        .select('id, inventory_id, tenancy_id, author_id, finding_ref, inventory_version, finding_snapshot, comment_type, body, created_at')
        .in('inventory_id', inventoryIds)
        .in('tenancy_id', tenancyIds)
        .order('created_at', { ascending: true });
      if (commentsError) return json({ error: commentsError.message }, 500);
      const { data: auditEvents, error: auditError } = await admin
        .from('inventory_audit_events')
        .select('id, inventory_id, tenancy_id, actor_id, event_type, event_data, created_at')
        .in('inventory_id', inventoryIds)
        .in('tenancy_id', tenancyIds)
        .order('created_at', { ascending: true });
      if (auditError) return json({ error: auditError.message }, 500);
      const inventoryById = new Map((inventories || []).map((inventory) => [inventory.id, inventory]));
      const commentsByShareKey = new Map();
      const eventsByShareKey = new Map();
      for (const comment of comments || []) {
        const key = `${comment.inventory_id}:${comment.tenancy_id}`;
        commentsByShareKey.set(key, [...(commentsByShareKey.get(key) || []), comment]);
      }
      for (const event of auditEvents || []) {
        const key = `${event.inventory_id}:${event.tenancy_id}`;
        eventsByShareKey.set(key, [...(eventsByShareKey.get(key) || []), event]);
      }

      const sharedInventories = await Promise.all(shares.map(async (share) => {
        const inventory = inventoryById.get(share.inventory_id);
        if (!inventory) return null;
        const signedPhotos = await Promise.all((inventory.photos_json || [])
          .map((path) => createAuthorizedStorageUrl(admin, 'property-evidence', path, 900, inventory.created_by || [])));
        return {
          ...inventory,
          photos: signedPhotos,
          share,
          comments: commentsByShareKey.get(`${inventory.id}:${share.tenancy_id}`) || [],
          audit_events: eventsByShareKey.get(`${inventory.id}:${share.tenancy_id}`) || [],
        };
      }));
      return json({ inventories: sharedInventories.filter(Boolean) });
    }

    const inventoryMatch = path.match(/^inventories\/([^/]+)$/);
    if (inventoryMatch && method === 'GET') {
      const inventoryId = inventoryMatch[1];
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id, tenancy_id, created_by, photos_json, ai_inventory_json, created_at')
        .eq('id', inventoryId)
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory) return json({ error: 'Inventory not found' }, 404);

      let sharesQuery = admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, shared_at, receipt_acknowledged_at, receipt_acknowledged_version, tenant_position, tenant_position_at, tenant_position_version')
        .eq('inventory_id', inventory.id);
      if (profile?.role !== 'landlord') {
        if (profile?.role !== 'tenant') return json({ error: 'Not authorized' }, 403);
        const { data: occupant } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        const tenancyIds = [...new Set((occupant || []).map((row) => row.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ error: 'Not authorized' }, 403);
        const { data: activeTenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeTenancyIds = (activeTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ error: 'No active tenancy is linked to this account' }, 403);
        sharesQuery = sharesQuery.in('tenancy_id', activeTenancyIds);
      }
      const { data: shares, error: sharesError } = await sharesQuery;
      if (sharesError) return json({ error: sharesError.message }, 500);

      const { data: property, error: propertyError } = await admin
        .from('properties')
        .select('id, landlord_id, building_id')
        .eq('id', inventory.property_id)
        .maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (profile?.role === 'landlord' && property?.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);
      if (profile?.role === 'tenant' && !shares?.length) return json({ error: 'Inventory has not been shared with this tenancy' }, 404);

      let commentsQuery = admin
        .from('inventory_comments')
        .select('id, inventory_id, tenancy_id, author_id, finding_ref, inventory_version, finding_snapshot, comment_type, body, created_at')
        .eq('inventory_id', inventory.id)
        .order('created_at', { ascending: true });
      let auditQuery = admin
        .from('inventory_audit_events')
        .select('id, tenancy_id, actor_id, event_type, event_data, created_at')
        .eq('inventory_id', inventory.id)
        .order('created_at', { ascending: true });
      if (profile?.role === 'tenant') {
        const tenancyIds = shares.map((share) => share.tenancy_id);
        commentsQuery = commentsQuery.in('tenancy_id', tenancyIds);
        auditQuery = auditQuery.in('tenancy_id', tenancyIds);
      }
      const [{ data: comments, error: commentsError }, { data: auditEvents, error: auditError }] = await Promise.all([
        commentsQuery,
        auditQuery,
      ]);
      if (commentsError) return json({ error: commentsError.message }, 500);
      if (auditError) return json({ error: auditError.message }, 500);
      const signedPhotos = await Promise.all((inventory.photos_json || [])
        .map((photoPath) => createAuthorizedStorageUrl(admin, 'property-evidence', photoPath, 900, inventory.created_by || [])));
      return json({
        inventory: { ...inventory, photos: signedPhotos },
        shares,
        comments,
        audit_events: auditEvents,
      });
    }

    const inventoryShareActionMatch = path.match(/^inventory-shares\/([^/]+)\/(comments|acknowledgement)$/);
    const inventoryShareMatch = path.match(/^inventories\/([^/]+)\/share$/);
    if (inventoryShareMatch && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can share an inventory' }, 403);
      const body = await request.json();
      if (!body.tenancy_id) return json({ error: 'tenancy_id is required' }, 400);
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id, tenancy_id, ai_inventory_json')
        .eq('id', inventoryShareMatch[1])
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory) return json({ error: 'Inventory not found' }, 404);
      if (inventory.ai_inventory_json?.review_status !== 'reviewed') {
        return json({ error: 'Review and save the inventory before sharing it' }, 409);
      }
      const { data: property, error: propertyError } = await admin
        .from('properties')
        .select('id, landlord_id, building_id')
        .eq('id', inventory.property_id)
        .maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (!property || property.landlord_id !== user.id) return json({ error: 'Not authorized for this property' }, 403);
      const { data: tenancy, error: tenancyError } = await admin
        .from('tenancies')
        .select('id, property_id, building_id, landlord_id, status, end_date')
        .eq('id', body.tenancy_id)
        .maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      const tenancyMatchesProperty = tenancy && tenancy.landlord_id === user.id && (
        tenancy.property_id === property.id
        || (property.building_id && tenancy.building_id === property.building_id)
      ) && (!inventory.tenancy_id || inventory.tenancy_id === tenancy.id);
      if (!tenancyMatchesProperty || !tenancyIsActive(tenancy)) {
        return json({ error: 'Choose an active tenancy for this property or its building' }, 403);
      }
      const { data: occupants, error: occupantsError } = await admin
        .from('tenancy_occupants')
        .select('id')
        .eq('tenancy_id', tenancy.id)
        .not('user_id', 'is', null);
      if (occupantsError) return json({ error: occupantsError.message }, 500);
      if (!occupants?.length) return json({ error: 'This tenancy has no accepted tenant accounts' }, 409);

      const { data: existingShare, error: existingShareError } = await admin
        .from('inventory_shares')
        .select('id')
        .eq('inventory_id', inventory.id)
        .eq('tenancy_id', tenancy.id)
        .maybeSingle();
      if (existingShareError) return json({ error: existingShareError.message }, 500);
      if (existingShare) return json({ error: 'This inventory has already been shared with this tenancy' }, 409);

      const now = new Date().toISOString();
      const { data: share, error: shareError } = await admin.from('inventory_shares').insert({
        inventory_id: inventory.id,
        tenancy_id: tenancy.id,
        shared_by: user.id,
        shared_at: now,
      }).select().single();
      if (shareError) return json({ error: shareError.message }, 500);
      const { error: auditError } = await admin.from('inventory_audit_events').insert({
        inventory_id: inventory.id,
        tenancy_id: tenancy.id,
        actor_id: user.id,
        event_type: 'shared',
        event_data: { share_id: share.id },
      });
      if (auditError) return json({ error: auditError.message }, 500);
      const { data: notifiedOccupants } = await admin
        .from('tenancy_occupants')
        .select('user_id')
        .eq('tenancy_id', tenancy.id)
        .not('user_id', 'is', null);
      for (const occupant of notifiedOccupants || []) {
        await createNotification(admin, {
          userId: occupant.user_id,
          type: 'inventory_shared',
          message: 'A reviewed inventory has been shared with your tenancy.',
          eventKey: `inventory_shared:${share.id}:${occupant.user_id}`,
          data: { inventory_id: inventory.id, tenancy_id: tenancy.id, share_id: share.id },
        });
      }
      return json({ share }, 201);
    }

    if (inventoryShareActionMatch && method === 'POST' && inventoryShareActionMatch[2] === 'comments') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can comment on shared inventories' }, 403);
      const body = await request.json();
      const commentBody = typeof body.body === 'string' ? body.body.trim() : '';
      const commentType = body.comment_type;
      if (!commentBody || commentBody.length > 5000) return json({ error: 'Comment must be 1-5000 characters' }, 400);
      if (!['comment', 'existing_defect', 'inaccuracy'].includes(commentType)) return json({ error: 'Invalid comment type' }, 400);
      const { data: shares, error: shareError } = await admin
        .from('inventory_shares')
        .select('inventory_id, tenancy_id')
        .eq('id', inventoryShareActionMatch[1])
        .maybeSingle();
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares) return json({ error: 'Inventory share not found' }, 404);
      const { data: occupant, error: occupantError } = await admin
        .from('tenancy_occupants')
        .select('id')
        .eq('user_id', user.id)
        .eq('tenancy_id', shares.tenancy_id)
        .maybeSingle();
      if (occupantError) return json({ error: occupantError.message }, 500);
      if (!occupant) return json({ error: 'Not authorized for this inventory share' }, 403);
      const { data: tenancy } = await admin
        .from('tenancies')
        .select('status,end_date')
        .eq('id', shares.tenancy_id)
        .maybeSingle();
      if (!tenancyIsActive(tenancy)) {
        return json({ error: 'This tenancy is no longer active' }, 403);
      }
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('ai_inventory_json')
        .eq('id', shares.inventory_id)
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      const findings = inventory?.ai_inventory_json || {};
      const inventoryVersion = findings.version || 1;
      if (body.inventory_version !== inventoryVersion) {
        return json({ error: 'Inventory changed since it was loaded. Reload before commenting.' }, 409);
      }
      let findingSnapshot;
      if (body.finding_ref === 'summary') {
        findingSnapshot = { summary: findings.summary || '' };
      } else {
        const match = typeof body.finding_ref === 'string'
          ? body.finding_ref.match(/^room:(\d+)(?::item:(\d+))?$/)
          : null;
        if (!match) return json({ error: 'Select a valid inventory finding' }, 400);
        const room = findings.rooms?.[Number(match[1])];
        if (!room) return json({ error: 'Finding no longer exists' }, 409);
        if (match[2] == null) {
          findingSnapshot = { room: room.name, notes: room.overall_notes || '' };
        } else {
          const item = room.items?.[Number(match[2])];
          if (!item) return json({ error: 'Finding no longer exists' }, 409);
          findingSnapshot = { room: room.name, item: { ...item } };
        }
      }
      const { data: comment, error: commentError } = await admin.from('inventory_comments').insert({
        inventory_id: shares.inventory_id,
        tenancy_id: shares.tenancy_id,
        author_id: user.id,
        finding_ref: body.finding_ref,
        inventory_version: inventoryVersion,
        finding_snapshot: findingSnapshot,
        comment_type: commentType,
        body: commentBody,
      }).select().single();
      if (commentError) return json({ error: commentError.message }, 500);
      const { error: auditError } = await admin.from('inventory_audit_events').insert({
        inventory_id: shares.inventory_id,
        tenancy_id: shares.tenancy_id,
        actor_id: user.id,
        event_type: 'commented',
        event_data: { comment_id: comment.id, comment_type: commentType, finding_ref: comment.finding_ref },
      });
      if (auditError) return json({ error: auditError.message }, 500);
      return json({ comment }, 201);
    }

    if (inventoryShareActionMatch && method === 'POST' && inventoryShareActionMatch[2] === 'acknowledgement') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can acknowledge a shared inventory' }, 403);
      const body = await request.json();
      if (body.acknowledged != null && body.acknowledged !== true) {
        return json({ error: 'acknowledged may only be set to true' }, 400);
      }
      if (body.position != null && !['not_recorded', 'agrees', 'disagrees'].includes(body.position)) {
        return json({ error: 'position must be not_recorded, agrees, or disagrees' }, 400);
      }
      if (body.acknowledged !== true && body.position == null) {
        return json({ error: 'Provide acknowledged=true or an agreement position' }, 400);
      }
      const { data: shares, error: shareError } = await admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, receipt_acknowledged_at, receipt_acknowledged_version, tenant_position, tenant_position_version')
        .eq('id', inventoryShareActionMatch[1])
        .maybeSingle();
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares) return json({ error: 'Inventory share not found' }, 404);
      const { data: occupant, error: occupantError } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id')
        .eq('user_id', user.id)
        .eq('tenancy_id', shares.tenancy_id)
        .maybeSingle();
      if (occupantError) return json({ error: occupantError.message }, 500);
      if (!occupant) return json({ error: 'Not authorized for this inventory share' }, 403);
      const { data: activeTenancy } = await admin
        .from('tenancies')
        .select('status,end_date')
        .eq('id', shares.tenancy_id)
        .maybeSingle();
      if (!tenancyIsActive(activeTenancy)) {
        return json({ error: 'This tenancy is no longer active' }, 403);
      }
      const share = shares;
      const timestamp = new Date().toISOString();
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('ai_inventory_json')
        .eq('id', share.inventory_id)
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      const inventoryVersion = inventory?.ai_inventory_json?.version || 1;
      const previousPosition = share.tenant_position_version === inventoryVersion ? share.tenant_position : 'not_recorded';
      const nextPosition = body.position == null ? previousPosition : body.position;
      const newReceiptAcknowledgement = body.acknowledged === true
        && share.receipt_acknowledged_version !== inventoryVersion;
      const positionChanged = body.position != null && nextPosition !== previousPosition;
      const update = newReceiptAcknowledgement
        ? { receipt_acknowledged_at: timestamp, receipt_acknowledged_version: inventoryVersion }
        : {};
      if (positionChanged) {
        update.tenant_position = nextPosition;
        update.tenant_position_at = timestamp;
        update.tenant_position_version = inventoryVersion;
      }
      if (Object.keys(update).length === 0) return json({ share });
      const { data: updatedShare, error: updateError } = await admin
        .from('inventory_shares')
        .update(update)
        .eq('id', share.id)
        .select()
        .single();
      if (updateError) return json({ error: updateError.message }, 500);
      const auditEvents = [];
      if (newReceiptAcknowledgement) {
        auditEvents.push({
          inventory_id: share.inventory_id,
          tenancy_id: share.tenancy_id,
          actor_id: user.id,
          event_type: 'receipt_acknowledged',
          event_data: {
            receipt_acknowledged_at: updatedShare.receipt_acknowledged_at,
            receipt_acknowledged_version: updatedShare.receipt_acknowledged_version,
            tenant_position: updatedShare.tenant_position,
            tenant_position_version: updatedShare.tenant_position_version,
          },
        });
      }
      if (positionChanged) {
        auditEvents.push({
          inventory_id: share.inventory_id,
          tenancy_id: share.tenancy_id,
          actor_id: user.id,
          event_type: previousPosition === 'not_recorded' ? 'position_recorded' : 'position_changed',
          event_data: {
            tenant_position: updatedShare.tenant_position,
            tenant_position_at: updatedShare.tenant_position_at,
            tenant_position_version: updatedShare.tenant_position_version,
          },
        });
      }
      if (auditEvents.length > 0) {
        const { error: auditError } = await admin.from('inventory_audit_events').insert(auditEvents);
        if (auditError) return json({ error: auditError.message }, 500);
      }
      return json({ share: updatedShare });
    }

    // ===== AI: GENERATE INVENTORY =====
    if (path === 'inventories/generate' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, photo_paths } = body;
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create inventory drafts' }, 403);
      if (!property_id || !Array.isArray(photo_paths) || photo_paths.length === 0 || photo_paths.length > 20) {
        return json({ error: 'property_id and 1-20 photo_paths[] are required' }, 400);
      }
      try { await ensurePropertyOrTenancyAccess(admin, user, profile, property_id, tenancy_id); }
      catch (error) { return json({ error: error.message }, 403); }
      if (photo_paths.some((path) => typeof path !== 'string' || !path.startsWith(`${user.id}/`) || path.includes('..'))) {
        return json({ error: 'Photo paths must belong to your account' }, 403);
      }
      const signedPhotoResults = await Promise.all(
        photo_paths.map((path) => createAuthorizedStorageUrl(admin, 'property-evidence', path, 300, user.id))
      );
      const photoUrls = signedPhotoResults;
      await ensureAiRunAllowed(admin, user, profile);
      const ai = {
        ...(await aiInventoryFromPhotos(photoUrls)),
        review_status: 'draft',
        version: 1,
        review_history: [],
      };
      await chargeAiRun(admin, user, profile);
      const { data, error } = await admin
        .from('inventories')
        .insert({
          property_id,
          tenancy_id: tenancy_id || null,
          created_by: user.id,
          photos_json: photo_paths,
          ai_inventory_json: ai,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ inventory: data });
    }

    if (inventoryMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can review inventory drafts' }, 403);
      const { data: existing, error: existingError } = await admin
        .from('inventories')
        .select('id, property_id, tenancy_id, created_by, ai_inventory_json')
        .eq('id', inventoryMatch[1])
        .maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Inventory not found' }, 404);
      if (existing.created_by !== user.id) return json({ error: 'Not authorized to review this inventory' }, 403);
      try { await ensurePropertyOrTenancyAccess(admin, user, profile, existing.property_id, existing.tenancy_id); }
      catch (error) { return json({ error: error.message }, 403); }

      const body = await request.json();
      const draft = body.ai_inventory_json;
      const allowedConditions = new Set(['excellent', 'good', 'fair', 'poor', 'damaged', 'unknown']);
      if (!draft || typeof draft.summary !== 'string' || !Array.isArray(draft.rooms)) {
        return json({ error: 'A summary and rooms[] are required' }, 400);
      }
      for (const room of draft.rooms) {
        if (!room || typeof room.name !== 'string' || !Array.isArray(room.items)) {
          return json({ error: 'Each room must have a name and items[]' }, 400);
        }
        if (
          !allowedConditions.has(room.walls_condition || 'unknown')
          || !allowedConditions.has(room.floor_condition || 'unknown')
        ) return json({ error: 'Room conditions must use a supported condition' }, 400);
        for (const item of room.items) {
          if (
            !item
            || typeof item.item !== 'string'
            || !allowedConditions.has(item.condition)
            || (item.quantity !== '' && item.quantity != null && (!Number.isFinite(item.quantity) || item.quantity < 0))
          ) {
            return json({ error: 'Each item must have a name and valid condition' }, 400);
          }
        }
      }

      const previous = existing.ai_inventory_json || {};
      if (body.base_version !== (previous.version || 1)) {
        return json({ error: 'Inventory changed since it was loaded. Reload before saving.' }, 409);
      }
      const version = (Number.isInteger(previous.version) ? previous.version : 1) + 1;
      const previousSnapshot = { summary: previous.summary || '', rooms: previous.rooms || [] };
      const reviewed = {
        ...draft,
        review_status: 'reviewed',
        version,
        review_history: [
          ...(Array.isArray(previous.review_history) ? previous.review_history : []),
          { version: previous.version || 1, saved_at: new Date().toISOString(), snapshot: previousSnapshot },
        ],
      };
      const { data, error } = await admin
        .from('inventories')
        .update({ ai_inventory_json: reviewed })
        .eq('id', existing.id)
        .select()
        .single();
      if (error) return json({ error: error.message }, 500);
      const { error: auditError } = await admin.from('inventory_audit_events').insert({
        inventory_id: existing.id,
        actor_id: user.id,
        event_type: 'reviewed',
        event_data: { version, previous_version: previous.version || 1 },
      });
      if (auditError) return json({ error: auditError.message }, 500);
      return json({ inventory: data });
    }

    // ===== AI: UPLOAD CONTRACT PDF + PARSE =====
    if (path === 'contracts/upload-and-parse' && method === 'POST') {
      const form = await request.formData();
      const file = form.get('file');
      const tenancy_id = form.get('tenancy_id');
      if (!file || !tenancy_id) return json({ error: 'file and tenancy_id required' }, 400);
      const { data: tenancyAccess } = await admin.from('tenancies').select('id, property_id, landlord_id, status, end_date').eq('id', tenancy_id).maybeSingle();
      if (!tenancyAccess) return json({ error: 'Tenancy not found' }, 404);
      if (profile?.role === 'landlord') {
        if (tenancyAccess.landlord_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
      } else {
        if (!tenancyIsActive(tenancyAccess)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant } = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy_id).eq('user_id', user.id).maybeSingle();
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      await ensureAiRunAllowed(admin, user, profile);
      const arrayBuffer = await file.arrayBuffer();
      const buf = Buffer.from(arrayBuffer);

      // Upload to storage
      const filePath = `${user.id}/${tenancy_id}/${Date.now()}-${file.name}`;
      const { error: upErr } = await admin.storage.from('contracts').upload(filePath, buf, {
        contentType: file.type || 'application/pdf',
        upsert: false,
      });
      if (upErr) return json({ error: 'Upload failed: ' + upErr.message }, 400);

      // Extract text
      let rawText = '';
      try {
        if (file.type === 'application/pdf' || file.name?.toLowerCase().endsWith('.pdf')) {
          const pdfParse = (await import('pdf-parse')).default;
          const result = await pdfParse(buf);
          rawText = result.text || '';
        } else {
          rawText = buf.toString('utf-8');
        }
      } catch (e) {
        console.error('PDF parse error', e);
        return json({ error: 'Failed to extract text from file: ' + e.message }, 400);
      }
      if (!rawText.trim()) return json({ error: 'No text extracted from document' }, 400);

      const ai = await aiContractParse(rawText);
      await chargeAiRun(admin, user, profile);
      const { data, error } = await admin
        .from('contracts')
        .insert({
          tenancy_id,
          raw_text: rawText.slice(0, 50000),
          file_path: filePath,
          file_url: null,
          ai_summary_json: ai,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({
        contract: {
          ...data,
          file_url: await createAuthorizedStorageUrl(admin, 'contracts', filePath, 900, user.id),
        },
        ai,
      });
    }

    // ===== AI: PARSE CONTRACT (raw text) =====
    if (path === 'contracts/parse' && method === 'POST') {
      const body = await request.json();
      const { tenancy_id, raw_text, file_path, file_url } = body;
      if (!tenancy_id || !raw_text) {
        return json({ error: 'tenancy_id and raw_text are required' }, 400);
      }
      if (file_path && file_url) return json({ error: 'Provide only one contract file reference' }, 400);
      let verifiedFilePath = null;
      if (file_path || file_url) {
        try {
          [verifiedFilePath] = validateOwnedStorageReferences(user.id, 'contracts', [file_path || file_url]);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      const { data: tenancyAccess } = await admin.from('tenancies').select('id, landlord_id, status, end_date').eq('id', tenancy_id).maybeSingle();
      if (!tenancyAccess) return json({ error: 'Tenancy not found' }, 404);
      if (profile?.role === 'landlord') {
        if (tenancyAccess.landlord_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
      } else {
        if (!tenancyIsActive(tenancyAccess)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant } = await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy_id).eq('user_id', user.id).maybeSingle();
        if (!occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      await ensureAiRunAllowed(admin, user, profile);
      const ai = await aiContractParse(raw_text);
      await chargeAiRun(admin, user, profile);
      const { data, error } = await admin
        .from('contracts')
        .insert({
          tenancy_id,
          raw_text: raw_text.slice(0, 50000),
          file_path: verifiedFilePath,
          file_url: null,
          ai_summary_json: ai,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ contract: data });
    }

    if (path === 'contracts/generate' && method === 'POST') {
      const body = await request.json();
      const { tenancy_id, extra_details } = body;
      if (!tenancy_id) return json({ error: 'tenancy_id required' }, 400);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies').select('*').eq('id', tenancy_id).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy) return json({ error: 'Tenancy not found' }, 404);
      if (profile?.role === 'landlord') {
        if (tenancy.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);
      } else {
        if (!tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant) return json({ error: 'Not authorized' }, 403);
      }
      let property = null;
      if (tenancy.property_id) {
        const { data: propertyRow, error: propertyError } = await admin.from('properties').select('*').eq('id', tenancy.property_id).maybeSingle();
        if (propertyError) return json({ error: propertyError.message }, 500);
        property = propertyRow;
      } else if (tenancy.building_id) {
        const { data: building, error: buildingError } = await admin.from('buildings').select('*').eq('id', tenancy.building_id).maybeSingle();
        if (buildingError) return json({ error: buildingError.message }, 500);
        property = building ? {
          address_line1: building.address_line1,
          city: building.city,
          postcode: building.postcode,
          country: building.country,
        } : null;
      }
      await ensureAiRunAllowed(admin, user, profile);
      const ai = await aiContractGenerate({ ...tenancy, property }, extra_details || '');
      await chargeAiRun(admin, user, profile);
      const { data: contractData, error: contractError } = await admin.from('contracts').insert({
        tenancy_id,
        raw_text: ai.draft_text || ai.contract_text || '',
        ai_summary_json: ai,
      }).select().single();
      if (contractError) return json({ error: contractError.message }, 400);
      return json({ contract: contractData, ai });
    }

    if (path === 'contracts' && method === 'GET') {
      let query = admin.from('contracts').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const tenancyIds = [];
        const { data: tenancies, error: tenancyError } = await admin
          .from('tenancies')
          .select('id')
          .eq('landlord_id', user.id);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        for (const tenancy of tenancies || []) tenancyIds.push(tenancy.id);
        if (!tenancyIds.length) return json({ contracts: [] });
        query = query.in('tenancy_id', tenancyIds);
      } else {
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ contracts: [] });
        const { data: tenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeIds = (tenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeIds.length) return json({ contracts: [] });
        query = query.in('tenancy_id', activeIds);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const contracts = await Promise.all((data || []).map(async (contract) => {
        if (!contract.signed_file_path) return contract;
        const { data: tenancy } = await admin
          .from('tenancies')
          .select('landlord_id, tenant_id')
          .eq('id', contract.tenancy_id)
          .maybeSingle();
        const allowedOwners = [tenancy?.landlord_id, tenancy?.tenant_id].filter(Boolean);
        return {
          ...contract,
          signed_file_url: await createAuthorizedStorageUrl(
            admin,
            'contracts',
            contract.signed_file_path,
            900,
            allowedOwners,
          ),
        };
      }));
      return json({ contracts });
    }

    const contractMatch = path.match(/^contracts\/([^/]+)$/);
    if (contractMatch && method === 'PATCH') {
      const contractId = contractMatch[1];
      const body = await request.json();
      const { data: contract, error: contractError } = await admin
        .from('contracts')
        .select('*')
        .eq('id', contractId)
        .maybeSingle();
      if (contractError) return json({ error: contractError.message }, 500);
      if (!contract) return json({ error: 'Agreement not found' }, 404);
      const { data: tenancy, error: tenancyError } = await admin
        .from('tenancies')
        .select('id, landlord_id, status, end_date')
        .eq('id', contract.tenancy_id)
        .maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy) return json({ error: 'Tenancy not found' }, 404);

      if (profile?.role === 'landlord') {
        if (tenancy.landlord_id !== user.id) return json({ error: 'Not authorized for this agreement' }, 403);
      } else {
        if (!tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', tenancy.id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant) return json({ error: 'Not authorized for this agreement' }, 403);
      }

      if (body.draft_text !== undefined && profile?.role === 'landlord') {
        if (!['draft', 'landlord_review'].includes(contract.status)) {
          return json({ error: 'Issued agreements cannot be edited. Supersede the version instead.' }, 409);
        }
        const nextVersion = Number(contract.version || 1) + 1;
        await admin.from('contract_versions').insert({
          contract_id: contract.id,
          version: contract.version || 1,
          draft_text: contract.draft_text || contract.raw_text,
          raw_text: contract.raw_text,
          ai_summary_json: contract.ai_summary_json,
          file_path: contract.file_path,
          changed_by: user.id,
          change_reason: body.change_reason || 'Landlord draft revision',
        });
        const draftText = String(body.draft_text || '').trim();
        if (!draftText) return json({ error: 'Agreement text cannot be empty' }, 400);
        const { data: updated, error: updateError } = await admin
          .from('contracts')
          .update({
            draft_text: draftText,
            raw_text: draftText,
            version: nextVersion,
            status: body.status || 'landlord_review',
            updated_at: new Date().toISOString(),
          })
          .eq('id', contractId)
          .select()
          .single();
        if (updateError) return json({ error: updateError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'draft_edited',
          event_data: { version: nextVersion, status: updated.status },
          ip_address: request.headers.get('x-forwarded-for') || null,
          user_agent: request.headers.get('user-agent') || null,
        });
        return json({ contract: updated });
      }

      if (body.action === 'supersede' && profile?.role === 'landlord') {
        if (['draft', 'landlord_review', 'cancelled', 'superseded'].includes(contract.status)) {
          return json({ error: 'This agreement cannot be superseded from its current status' }, 409);
        }
        const now = new Date().toISOString();
        const { data: superseded, error: supersedeError } = await admin
          .from('contracts')
          .update({ status: 'superseded', updated_at: now })
          .eq('id', contractId)
          .select()
          .single();
        if (supersedeError) return json({ error: supersedeError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'superseded',
          event_data: { from_status: contract.status, version: superseded.version },
        });
        return json({ contract: superseded });
      }

      if (body.action === 'cancel' && profile?.role === 'landlord') {
        if (['countersigned', 'cancelled', 'superseded'].includes(contract.status)) {
          return json({ error: 'This agreement cannot be cancelled from its current status' }, 409);
        }
        const now = new Date().toISOString();
        const { data: cancelled, error: cancelError } = await admin
          .from('contracts')
          .update({ status: 'cancelled', updated_at: now })
          .eq('id', contractId)
          .select()
          .single();
        if (cancelError) return json({ error: cancelError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'cancelled',
          event_data: { from_status: contract.status, version: cancelled.version },
        });
        return json({ contract: cancelled });
      }

      if (body.action === 'issue' && profile?.role === 'landlord') {
        if (!['draft', 'landlord_review'].includes(contract.status)) {
          return json({ error: 'Only draft agreements can be issued' }, 409);
        }
        const draftText = String(contract.draft_text || contract.raw_text || '').trim();
        if (!draftText) return json({ error: 'Agreement draft is empty' }, 400);
        const { data: updated, error: updateError } = await admin
          .from('contracts')
          .update({
            status: 'issued',
            issued_at: new Date().toISOString(),
            issued_by: user.id,
            draft_text: draftText,
            raw_text: draftText,
            updated_at: new Date().toISOString(),
          })
          .eq('id', contractId)
          .select()
          .single();
        if (updateError) return json({ error: updateError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'issued',
          event_data: { version: updated.version },
        });
        const { data: occupants } = await admin
          .from('tenancy_occupants')
          .select('user_id')
          .eq('tenancy_id', tenancy.id)
          .not('user_id', 'is', null);
        for (const occupant of occupants || []) {
          await createNotification(admin, {
            userId: occupant.user_id,
            type: 'agreement_issued',
            message: 'A tenancy agreement is ready for your review and signature.',
            eventKey: `agreement_issued:${contractId}:${occupant.user_id}`,
            data: { contract_id: contractId, tenancy_id: tenancy.id },
          });
        }
        return json({ contract: updated });
      }

      if (body.action === 'tenant_sign' && profile?.role === 'tenant') {
        if (contract.status !== 'issued') return json({ error: 'Agreement is not ready for tenant signature' }, 409);
        const signatureName = String(body.signature_name || '').trim();
        if (!signatureName || body.signature_consent !== true) {
          return json({ error: 'Typed signature name and explicit electronic-signature consent are required' }, 400);
        }
        const now = new Date().toISOString();
        const { data: updated, error: updateError } = await admin
          .from('contracts')
          .update({
            status: 'tenant_signed',
            tenant_reviewed_at: now,
            tenant_signed_at: now,
            tenant_signature_name: signatureName,
            tenant_signature_consent: true,
            updated_at: now,
          })
          .eq('id', contractId)
          .select()
          .single();
        if (updateError) return json({ error: updateError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'tenant_signed',
          event_data: { signature_name: signatureName, version: updated.version, consent: true },
          ip_address: request.headers.get('x-forwarded-for') || null,
          user_agent: request.headers.get('user-agent') || null,
        });
        await createNotification(admin, {
          userId: tenancy.landlord_id,
          type: 'agreement_tenant_signed',
          message: 'The tenant has signed the tenancy agreement and it requires countersigning.',
          eventKey: `agreement_tenant_signed:${contractId}`,
          data: { contract_id: contractId, tenancy_id: tenancy.id },
        });
        return json({ contract: updated });
      }

      if (body.action === 'landlord_countersign' && profile?.role === 'landlord') {
        if (contract.status !== 'tenant_signed') return json({ error: 'Tenant signature is required before countersigning' }, 409);
        const signatureName = String(body.signature_name || '').trim();
        if (!signatureName || body.signature_consent !== true) {
          return json({ error: 'Landlord signature name and explicit consent are required' }, 400);
        }
        const now = new Date().toISOString();
        const { data: updated, error: updateError } = await admin
          .from('contracts')
          .update({
            status: 'countersigned',
            landlord_countersigned_at: now,
            landlord_signature_name: signatureName,
            landlord_signature_consent: true,
            updated_at: now,
          })
          .eq('id', contractId)
          .select()
          .single();
        if (updateError) return json({ error: updateError.message }, 500);
        await admin.from('contract_audit_events').insert({
          contract_id: contractId,
          actor_id: user.id,
          event_type: 'landlord_countersigned',
          event_data: { signature_name: signatureName, version: updated.version, consent: true },
          ip_address: request.headers.get('x-forwarded-for') || null,
          user_agent: request.headers.get('user-agent') || null,
        });
        const [{ data: landlordProfile }, { data: tenantProfile }] = await Promise.all([
          admin.from('profiles').select('name,email').eq('id', user.id).maybeSingle(),
          admin.from('profiles').select('name,email').eq('id', tenancy.tenant_id).maybeSingle(),
        ]);
        const signedPdf = await createAgreementPdfBuffer({
          contract: updated,
          tenancy,
          landlordName: landlordProfile?.name || landlordProfile?.email,
          tenantName: tenantProfile?.name || tenantProfile?.email,
        });
        const signedPath = `${user.id}/${contractId}/v${updated.version || 1}-countersigned.pdf`;
        const { error: signedUploadError } = await admin.storage.from('contracts').upload(signedPath, signedPdf, {
          contentType: 'application/pdf',
          upsert: false,
        });
        if (signedUploadError) return json({ error: `Countersigned PDF could not be stored: ${signedUploadError.message}` }, 500);
        await admin
          .from('contracts')
          .update({ signed_file_path: signedPath, updated_at: new Date().toISOString() })
          .eq('id', contractId);
        const { data: occupants } = await admin
          .from('tenancy_occupants')
          .select('user_id')
          .eq('tenancy_id', tenancy.id)
          .not('user_id', 'is', null);
        for (const occupant of occupants || []) {
          await createNotification(admin, {
            userId: occupant.user_id,
            type: 'agreement_countersigned',
            message: 'The tenancy agreement has been countersigned.',
            eventKey: `agreement_countersigned:${contractId}:${occupant.user_id}`,
            data: { contract_id: contractId, tenancy_id: tenancy.id },
          });
        }
        return json({ contract: updated });
      }

      return json({ error: 'Unsupported agreement action' }, 400);
    }

    // ===== INSPECTION SCHEDULING =====
    if (path === 'inspections' && method === 'GET') {
      let query = admin.from('inspections').select('*').order('scheduled_at', { ascending: true });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ inspections: [] });
        query = query.in('property_id', propertyIds);
      } else {
        const propertyIds = await getTenantPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ inspections: [] });
        const { data: occupancy } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (tenancyIds.length === 0) return json({ inspections: [] });
        const { data: activeTenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeTenancyIds = (activeTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ inspections: [] });
        query = query.in('property_id', propertyIds);
        query = query.in('tenancy_id', activeTenancyIds);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const inspections = await Promise.all((data || []).map(async (inspection) => ({
        ...inspection,
        before_photos_json: await signStorageReferences(admin, 'inspections', inspection.before_photos_json || [], 900, inspection.created_by || []),
        after_photos_json: await signStorageReferences(admin, 'inspections', inspection.after_photos_json || [], 900, inspection.created_by || []),
      })));
      return json({ inspections });
    }

    if (path === 'inspections/schedule' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can schedule inspections' }, 403);
      const body = await request.json();
      if (!body.property_id || !body.scheduled_at) return json({ error: 'property_id and scheduled_at required' }, 400);
      const { data: property, error: propertyError } = await admin
        .from('properties')
        .select('id, landlord_id, building_id')
        .eq('id', body.property_id)
        .maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (!property || property.landlord_id !== user.id) return json({ error: 'Not authorized for this property' }, 403);

      let occupancy = [];
      if (body.tenancy_id) {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id, landlord_id, property_id, building_id, status, end_date')
          .eq('id', body.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy) return json({ error: 'Tenancy not found' }, 404);
        const tenancyMatchesProperty = tenancy.property_id === property.id
          || (property.building_id && tenancy.building_id === property.building_id);
        if (tenancy.landlord_id !== user.id || !tenancyMatchesProperty) {
          return json({ error: 'Tenancy does not belong to this landlord or property' }, 403);
        }
        if (!tenancyIsActive(tenancy)) return json({ error: 'Cannot schedule an inspection for an inactive tenancy' }, 409);

        const { data: linkedOccupants, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('user_id')
          .eq('tenancy_id', tenancy.id)
          .not('user_id', 'is', null);
        if (occupantError) return json({ error: occupantError.message }, 500);
        occupancy = linkedOccupants || [];
      }
      const { data, error } = await admin.from('inspections').insert({
        property_id: body.property_id,
        tenancy_id: body.tenancy_id || null,
        created_by: user.id,
        title: body.title || 'Property inspection',
        scheduled_at: body.scheduled_at,
        reminder_at: body.reminder_at || null,
        status: 'scheduled',
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      for (const occupant of occupancy || []) {
        await createNotification(admin, {
          userId: occupant.user_id,
          type: 'inspection_scheduled',
          message: `Inspection scheduled for ${new Date(body.scheduled_at).toLocaleString()}.`,
          eventKey: `inspection_scheduled:${data.id}:${occupant.user_id}`,
          data: { inspection_id: data.id, property_id: body.property_id, scheduled_at: body.scheduled_at },
        });
      }
      return json({ inspection: data }, 201);
    }

    // ===== AI: COMPARE INSPECTION =====
    if (path === 'inspections/compare' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, before_urls, after_urls } = body;
      if (!property_id || !Array.isArray(before_urls) || !Array.isArray(after_urls)) {
        return json({ error: 'property_id, before_urls[], after_urls[] required' }, 400);
      }
      try { await ensurePropertyOrTenancyAccess(admin, user, profile, property_id, tenancy_id); }
      catch (error) { return json({ error: error.message }, 403); }
      if (before_urls.length > 20 || after_urls.length > 20) {
        return json({ error: 'Each inspection photo set must contain at most 20 files' }, 400);
      }
      let beforePaths;
      let afterPaths;
      try {
        beforePaths = validateOwnedStorageReferences(user.id, 'inspections', before_urls);
        afterPaths = validateOwnedStorageReferences(user.id, 'inspections', after_urls);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      const beforeSignedUrls = await signStorageReferences(admin, 'inspections', beforePaths, 900, user.id);
      const afterSignedUrls = await signStorageReferences(admin, 'inspections', afterPaths, 900, user.id);
      await ensureAiRunAllowed(admin, user, profile);
      const ai = await aiCompareInspection(beforeSignedUrls, afterSignedUrls);
      await chargeAiRun(admin, user, profile);
      const { data, error } = await admin
        .from('inspections')
        .insert({
          property_id,
          tenancy_id: tenancy_id || null,
          created_by: user.id,
          before_photos_json: beforePaths,
          after_photos_json: afterPaths,
          ai_report_json: ai,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({
        inspection: {
          ...data,
          before_photos_json: beforeSignedUrls,
          after_photos_json: afterSignedUrls,
        },
      });
    }

    // ===== ISSUES =====
    if (path === 'issues' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, title, description, photo_urls } = body;
      if (!property_id || !title) return json({ error: 'property_id and title required' }, 400);
      let allowed = false;
      if (profile?.role === 'landlord') {
        allowed = (await getUserPropertyIds(admin, user.id)).includes(property_id);
        if (allowed && tenancy_id) {
          const { data: tenancy, error: tenancyError } = await admin
            .from('tenancies')
            .select('id, property_id, landlord_id')
            .eq('id', tenancy_id)
            .maybeSingle();
          if (tenancyError) return json({ error: tenancyError.message }, 500);
          allowed = tenancy?.landlord_id === user.id && tenancy.property_id === property_id;
        }
      } else {
        if (!tenancy_id) return json({ error: 'An active tenancy_id is required' }, 400);
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id, property_id, status, end_date')
          .eq('id', tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        allowed = !!occupant && tenancyIsActive(tenancy) && tenancy.property_id === property_id;
      }
      if (!allowed) return json({ error: 'Not authorized for this property' }, 403);

      let photoPaths;
      try {
        photoPaths = validateOwnedStorageReferences(user.id, 'issues', photo_urls ?? []);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      const signedPhotoUrls = await signStorageReferences(admin, 'issues', photoPaths, 900, user.id);
      await ensureAiRunAllowed(admin, user, profile);
      let aiDraft = null;
      try {
        aiDraft = await aiDraftIssueMessage(title, description || '', signedPhotoUrls);
        await chargeAiRun(admin, user, profile);
      } catch (e) {
        console.error('AI draft failed', e);
      }

      const { data, error } = await admin
        .from('issues')
        .insert({
          property_id,
          tenancy_id: tenancy_id || null,
          created_by: user.id,
          title,
          description: description || null,
          photos_json: photoPaths,
          status: 'open',
          ai_drafted_message: aiDraft ? JSON.stringify(aiDraft) : null,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({
        issue: { ...data, photos_json: signedPhotoUrls },
        ai_draft: aiDraft,
      }, 201);
    }

    // Update issue status: /issues/:id (PATCH)
    const issueMatch = path.match(/^issues\/([^/]+)$/);
    if (issueMatch && method === 'PATCH') {
      const body = await request.json();
      const { data: existing } = await admin.from('issues').select('created_by, property_id, tenancy_id').eq('id', issueMatch[1]).maybeSingle();
      if (!existing) return json({ error: 'Issue not found' }, 404);
      const allowed = profile?.role === 'landlord'
        ? (await getUserPropertyIds(admin, user.id)).includes(existing.property_id)
        : existing.created_by === user.id;
      if (!allowed) return json({ error: 'Not authorized' }, 403);
      if (profile?.role === 'tenant') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', existing.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', existing.tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant || !tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
      }
      const { data, error } = await admin
        .from('issues')
        .update({ status: body.status })
        .eq('id', issueMatch[1])
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ issue: data });
    }

    // ===== COMPLIANCE =====
    if (path === 'compliance' && method === 'GET') {
      const propIds = profile?.role === 'landlord'
        ? await getUserPropertyIds(admin, user.id)
        : await getTenantPropertyIds(admin, user.id);
      if (propIds.length === 0) return json({ compliance: [] });
      let query = admin
        .from('compliance_items')
        .select('*, properties(address_line1, postcode), buildings(name,address_line1,postcode)')
        .order('expiry_date', { ascending: true });
      if (profile?.role === 'landlord') {
        const { data: ownedBuildings } = await admin
          .from('buildings')
          .select('id')
          .eq('landlord_id', user.id);
        const buildingIds = (ownedBuildings || []).map((building) => building.id);
        const clauses = [];
        if (propIds.length) clauses.push(`property_id.in.(${propIds.join(',')})`);
        if (buildingIds.length) clauses.push(`building_id.in.(${buildingIds.join(',')})`);
        if (!clauses.length) return json({ compliance: [] });
        query = query.or(clauses.join(','));
      } else {
        const occupancy = await admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        const tenancyIds = [...new Set((occupancy.data || []).map((item) => item.tenancy_id).filter(Boolean))];
        const { data: tenancies } = tenancyIds.length
          ? await admin.from('tenancies').select('building_id,status,end_date').in('id', tenancyIds)
          : { data: [] };
        const buildingIds = [...new Set((tenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.building_id).filter(Boolean))];
        const clauses = [];
        if (propIds.length) clauses.push(`property_id.in.(${propIds.join(',')})`);
        if (buildingIds.length) clauses.push(`building_id.in.(${buildingIds.join(',')})`);
        if (!clauses.length) return json({ compliance: [] });
        query = query
          .eq('shared_with_tenant', true)
          .eq('document_status', 'verified_by_landlord')
          .or(clauses.join(','));
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      if (profile?.role === 'landlord') {
        for (const item of data || []) {
          if (!item.expiry_date) continue;
          const days = Math.ceil((new Date(item.expiry_date) - new Date()) / 86400000);
          if (days >= 0 && days <= 60) {
            await createNotification(admin, {
              userId: user.id,
              type: 'compliance_expiry_reminder',
              message: `Compliance item ${item.type} expires on ${item.expiry_date}.`,
              eventKey: `compliance_expiry:${item.id}:${item.expiry_date}`,
              data: { compliance_id: item.id, property_id: item.property_id, expiry_date: item.expiry_date },
            });
          }
        }
      }
      return json({ compliance: data });
    }

    if (path === 'compliance' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage compliance' }, 403);
      const body = await request.json();
      if (!body.property_id && !body.building_id) return json({ error: 'Property or building required' }, 400);
      if (body.property_id) {
        const owned = (await getUserPropertyIds(admin, user.id)).includes(body.property_id);
        if (!owned) return json({ error: 'Not authorized for this property' }, 403);
      }
      if (body.building_id) {
        const { data: building, error: buildingError } = await admin
          .from('buildings')
          .select('id')
          .eq('id', body.building_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (buildingError) return json({ error: buildingError.message }, 500);
        if (!building) return json({ error: 'Not authorized for this building' }, 403);
      }
      let filePath = null;
      if (body.file_path) {
        try {
          [filePath] = validateOwnedStorageReferences(user.id, 'documents', [body.file_path]);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }

      const { data, error } = await admin
        .from('compliance_items')
        .insert({
          property_id: body.property_id,
          building_id: body.building_id || null,
          type: body.type,
          issue_date: body.issue_date || null,
          expiry_date: body.expiry_date,
          file_path: filePath,
          document_status: body.document_status || 'unverified',
          shared_with_tenant: !!body.shared_with_tenant,
          reviewed_by: body.document_status === 'verified_by_landlord' ? user.id : null,
          reviewed_at: body.document_status === 'verified_by_landlord' ? new Date().toISOString() : null,
          uploaded_by: user.id,
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);
      return json({ compliance: data }, 201);
    }

    // Delete compliance item
    const compDelMatch = path.match(/^compliance\/([^/]+)$/);
    if (compDelMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage compliance' }, 403);
      const { data: existing } = await admin.from('compliance_items').select('property_id,building_id').eq('id', compDelMatch[1]).maybeSingle();
      if (!existing) return json({ error: 'Compliance item not found' }, 404);
      let owned = false;
      if (existing.property_id) {
        owned = (await getUserPropertyIds(admin, user.id)).includes(existing.property_id);
      } else if (existing.building_id) {
        const { data: building } = await admin
          .from('buildings')
          .select('id')
          .eq('id', existing.building_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        owned = !!building;
      }
      if (!owned) return json({ error: 'Not authorized' }, 403);
      const { error } = await admin.from('compliance_items').delete().eq('id', compDelMatch[1]);
      if (error) return json({ error: error.message }, 400);
      return json({ ok: true });
    }

    // ===== SEND ISSUE EMAIL VIA RESEND =====
    const sendIssueMatch = path.match(/^issues\/([^/]+)\/send$/);
    if (sendIssueMatch && method === 'POST') {
      const issueId = sendIssueMatch[1];
      const body = await request.json().catch(() => ({}));
      const recipientEmail = body.to;
      if (!recipientEmail) return json({ error: 'Recipient email required' }, 400);

      const { data: issue } = await admin.from('issues').select('*').eq('id', issueId).maybeSingle();
      if (!issue) return json({ error: 'Issue not found' }, 404);
      const owned = profile?.role === 'landlord'
        ? (await getUserPropertyIds(admin, user.id)).includes(issue.property_id)
        : issue.created_by === user.id;
      if (!owned) return json({ error: 'Not authorized' }, 403);
      if (profile?.role === 'tenant') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', issue.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', issue.tenancy_id)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant || !tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
      }
      if (!issue.ai_drafted_message) return json({ error: 'No AI draft on this issue' }, 400);

      let draft;
      try { draft = JSON.parse(issue.ai_drafted_message); } catch { return json({ error: 'Invalid AI draft' }, 400); }

      if (!resendApiKey) return json({ error: 'Email provider not configured' }, 500);

      try {
        await sendEmailWithResend({
          to: recipientEmail,
          from: resendFromEmail,
          replyTo: user.email,
          subject: draft.subject || `Issue: ${issue.title}`,
          text: draft.body || issue.description || '',
          html: `<p>${(draft.body || issue.description || '').replace(/\n/g, '<br/>')}</p><p><em>Sent via HomeProof on behalf of ${user.email}</em></p>`,
        });
      } catch (e) {
        console.error('Resend error', e);
        return json({ error: 'Failed to send email: ' + (e.message || 'unknown') }, 500);
      }

      await admin.from('notifications').insert({
        user_id: user.id,
        message: `Email sent to ${recipientEmail} for issue: ${issue.title}`,
        type: 'issue_email_sent',
      });

      return json({ ok: true, sent_to: recipientEmail });
    }

    // ===== ISSUES list =====
    if (path === 'issues' && method === 'GET') {
      let q = admin.from('issues').select('*, properties(address_line1)').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const { data: props } = await admin.from('properties').select('id').eq('landlord_id', user.id);
        const ids = (props || []).map(p => p.id);
        if (ids.length === 0) return json({ issues: [] });
        q = q.in('property_id', ids);
      } else {
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ issues: [] });
        const { data: linkedTenancies, error: tenancyError } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const activeTenancyIds = (linkedTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ issues: [] });
        q = q.eq('created_by', user.id).in('tenancy_id', activeTenancyIds);
      }
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      const issues = await Promise.all((data || []).map(async (issue) => ({
        ...issue,
        photos_json: await signStorageReferences(admin, 'issues', issue.photos_json || [], 900, issue.created_by || []),
      })));
      return json({ issues });
    }

    // ===== AI: RENT PRICE ESTIMATOR =====
    if (path === 'rent/estimate' && method === 'POST') {
      const body = await request.json();
      const { city, postcode, country, bedrooms, bathrooms, property_type, condition, furnishing, extra_details, currency } = body;
      if (!city || bedrooms == null) return json({ error: 'city and bedrooms required' }, 400);
      await ensureAiRunAllowed(admin, user, profile);
      const cur = currency || 'GBP';
      const resp = await openai.chat.completions.create({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'You are a professional real estate appraiser with deep knowledge of rental markets worldwide.' },
          { role: 'user', content: `Estimate the monthly rent (in ${cur}) for this property:
- City: ${city}${postcode ? `, postcode ${postcode}` : ''}
- Country: ${country || 'United Kingdom'}
- Bedrooms: ${bedrooms}, Bathrooms: ${bathrooms || 'unknown'}
- Type: ${property_type || 'apartment'}
- Condition: ${condition || 'good'}
- Furnishing: ${furnishing || 'unfurnished'}
- Extra: ${extra_details || 'none'}

Return STRICT JSON:
{
  "currency": "${cur}",
  "conservative": <number>,
  "expected": <number>,
  "optimistic": <number>,
  "confidence": "low|medium|high",
  "comparables_basis": "Short note on what comparable properties typically rent for in this area",
  "factors_increasing_value": ["..."],
  "factors_decreasing_value": ["..."],
  "marketing_tips": ["3-5 short tips to maximize rent"]
}` },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 1500,
      });
      await chargeAiRun(admin, user, profile);
      return json({ estimate: JSON.parse(resp.choices[0].message.content) });
    }

    // ===== AI: DISPUTE EVIDENCE BUILDER =====
    if (path === 'disputes/build' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, dispute_type, tenant_position, landlord_position, language = 'en' } = body;
      if (!property_id || !dispute_type) return json({ error: 'property_id and dispute_type required' }, 400);
      try { await ensurePropertyOrTenancyAccess(admin, user, profile, property_id, tenancy_id); }
      catch (error) { return json({ error: error.message }, 403); }
      await ensureAiRunAllowed(admin, user, profile);

      // Pull all relevant evidence we have on file
      const [{ data: prop }, { data: tenancy }, { data: invs }, { data: insps }, { data: issues }, { data: contracts }, { data: compliance }] = await Promise.all([
        admin.from('properties').select('*').eq('id', property_id).maybeSingle(),
        tenancy_id ? admin.from('tenancies').select('*').eq('id', tenancy_id).maybeSingle() : Promise.resolve({ data: null }),
        admin.from('inventories').select('id, ai_inventory_json, created_at').eq('property_id', property_id),
        admin.from('inspections').select('id, ai_report_json, created_at').eq('property_id', property_id),
        admin.from('issues').select('id, title, description, status, ai_drafted_message, created_at').eq('property_id', property_id),
        admin.from('contracts').select('id, ai_summary_json, created_at').eq('tenancy_id', tenancy_id || '00000000-0000-0000-0000-000000000000'),
        admin.from('compliance_items').select('type, expiry_date').eq('property_id', property_id),
      ]);

      const evidenceContext = {
        property: prop ? { address: prop.address_line1, city: prop.city, postcode: prop.postcode } : null,
        tenancy: tenancy ? { start: tenancy.start_date, end: tenancy.end_date, rent: tenancy.rent_amount, deposit: tenancy.deposit_amount } : null,
        contract_summary: contracts?.[0]?.ai_summary_json || null,
        inventories: invs?.map(i => i.ai_inventory_json) || [],
        inspections: insps?.map(i => i.ai_report_json) || [],
        issues: issues || [],
        compliance: compliance || [],
      };

      const resp = await openai.chat.completions.create({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: 'You are an expert tenancy dispute advisor (UK/international). You build evidence bundles for deposit disputes, eviction defense, repair disputes, and tribunal/court submissions. Respond in language code "' + language + '".' },
          { role: 'user', content: `Build a comprehensive evidence bundle for this dispute.

DISPUTE TYPE: ${dispute_type}
TENANT POSITION: ${tenant_position || 'not provided'}
LANDLORD POSITION: ${landlord_position || 'not provided'}

EVIDENCE ON FILE:
${JSON.stringify(evidenceContext, null, 2)}

Return STRICT JSON:
{
  "executive_summary": "2-3 paragraph summary of dispute and which party has stronger evidence",
  "strongest_evidence": [{"source":"inventory|inspection|issue|contract|compliance", "fact":"...", "supports":"tenant|landlord|neutral"}],
  "weaknesses": [{"party":"tenant|landlord", "weakness":"..."}],
  "missing_evidence": ["Things that would strengthen the case if obtained"],
  "recommended_arguments": {
    "tenant": ["..."],
    "landlord": ["..." ]
  },
  "suggested_settlement": "Pragmatic compromise (if applicable)",
  "tribunal_or_court_advice": "What to expect if escalated, including which UK scheme (TDS, DPS, MyDeposits) or court is appropriate",
  "drafted_statement": "A formal 200-400 word statement either party could submit, written in neutral professional tone"
}` },
        ],
        response_format: { type: 'json_object' },
        max_tokens: 3500,
      });
      const ai = JSON.parse(resp.choices[0].message.content);
      await chargeAiRun(admin, user, profile);

      const { data, error } = await admin
        .from('disputes')
        .insert({
          property_id,
          tenancy_id: tenancy_id || null,
          created_by: user.id,
          title: `${dispute_type} dispute`,
          dispute_type,
          tenant_position,
          landlord_position,
          ai_evidence_bundle: ai,
          status: 'open',
        })
        .select()
        .single();
      if (error) return json({ error: error.message }, 400);

      // log activity
      try {
        await admin.from('activity_logs').insert({
          user_id: user.id,
          property_id,
          tenancy_id: tenancy_id || null,
          action: 'dispute_built',
          entity_type: 'dispute',
          entity_id: data.id,
        });
      } catch (e) {
        // Ignore activity log errors
      }

      return json({ dispute: data, ai });
    }

    // ===== DISPUTES list =====
    if (path === 'disputes' && method === 'GET') {
      let q = admin.from('disputes').select('*, properties(address_line1)').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const { data: props } = await admin.from('properties').select('id').eq('landlord_id', user.id);
        const ids = (props || []).map(p => p.id);
        if (ids.length === 0) return json({ disputes: [] });
        q = q.in('property_id', ids);
      } else {
        q = q.eq('created_by', user.id);
      }
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      return json({ disputes: data });
    }

    // ===== USER PLAN (for feature gating) =====
    if (path === 'user/plan' && method === 'GET') {
      const billingUserId = await resolveBillingAccount(admin, user, profile);
      const { data: sub } = await admin.from('user_subscriptions').select('*, subscription_plans(*)').eq('user_id', billingUserId).maybeSingle();
      const plan = sub?.plan_id || 'free';
      const planMeta = sub?.subscription_plans || { ...FREE_PLAN_INFO };
      const isExpired = sub?.current_period_end ? new Date(sub.current_period_end) < new Date() : false;
      const hasActiveStatus = ['active', 'trialing'].includes(sub?.status);
      const effectivePlan = hasActiveStatus && !isExpired ? planMeta : { ...FREE_PLAN_INFO };
      return json({
        plan: effectivePlan.id,
        plan_id: plan,
        max_properties: effectivePlan.max_properties,
        max_ai_runs_per_month: effectivePlan.max_ai_runs_per_month,
        ai_runs_used_this_month: sub?.ai_runs_used_this_month || 0,
        ai_runs_reset_at: sub?.ai_runs_reset_at || new Date().toISOString(),
        current_period_end: sub?.current_period_end || null,
        cancel_at_period_end: !!sub?.cancel_at_period_end,
        status: sub?.status || 'active',
        billing_owner: billingUserId === user.id ? 'self' : 'landlord',
      });
    }

    // ===== AI: TENANCY CO-PILOT CHAT =====
    if (path === 'chat' && method === 'POST') {
      const body = await request.json();
      const { messages = [], language = 'en' } = body;
      if (!Array.isArray(messages) || messages.length === 0) return json({ error: 'messages required' }, 400);
      await ensureAiRunAllowed(admin, user, profile);

      // Build user context (their properties + tenancies + issues + compliance)
      let context = '';
      try {
        if (profile?.role === 'landlord') {
          const { data: props } = await admin.from('properties').select('id, address_line1, city, postcode').eq('landlord_id', user.id);
          context += `User is a LANDLORD named ${profile?.name || user.email}.\nThey own ${props?.length || 0} properties: ${(props||[]).map(p => `${p.address_line1}, ${p.city||''}`).join('; ') || 'none'}.\n`;
          const propIds = (props || []).map(p => p.id);
          if (propIds.length) {
            const { data: tens } = await admin.from('tenancies').select('property_id, tenant_email, rent_amount, rent_frequency, start_date, end_date').in('property_id', propIds);
            context += `Tenancies: ${(tens||[]).map(t=>`${t.tenant_email||'unnamed'} @ ${t.rent_amount}/${t.rent_frequency}`).join('; ') || 'none'}.\n`;
            const { data: iss } = await admin.from('issues').select('title, status').in('property_id', propIds);
            context += `Issues: ${(iss||[]).map(i=>`${i.title} [${i.status}]`).join('; ') || 'none'}.\n`;
            const { data: comp } = await admin.from('compliance_items').select('type, expiry_date').in('property_id', propIds);
            context += `Compliance: ${(comp||[]).map(c=>`${c.type} expires ${c.expiry_date}`).join('; ') || 'none'}.\n`;
          }
        } else {
          const { data: tens } = await admin.from('tenancies').select('property_id, rent_amount, rent_frequency, start_date, end_date, properties(address_line1, city)').eq('tenant_id', user.id);
          context += `User is a TENANT named ${profile?.name || user.email}.\nTheir tenancies: ${(tens||[]).map(t=>`${t.properties?.address_line1} @ ${t.rent_amount}/${t.rent_frequency}`).join('; ') || 'none'}.\n`;
        }
      } catch (e) { console.error('chat context err', e); }

      const sysPrompt = `You are TenantAI, an expert AI assistant for property management and tenancy law. You help landlords and tenants with practical advice, legal context (UK by default unless the user mentions another country), and document drafting. Be concise and helpful.

USER CONTEXT:
${context}

Always respond in language code "${language}".`;

      const resp = await openai.chat.completions.create({
        model: 'gpt-4o',
        messages: [
          { role: 'system', content: sysPrompt },
          ...messages.slice(-20).map(m => ({ role: m.role, content: m.content })),
        ],
        max_tokens: 1000,
      });
      await chargeAiRun(admin, user, profile);
      return json({ reply: resp.choices[0].message.content });
    }

    return json({ error: `Route /${path} not found` }, 404);
  } catch (err) {
    console.error('API error', err);
    return json({ error: err.message || 'Internal server error' }, 500);
  }
}

export const GET = handle;
export const POST = handle;
export const PUT = handle;
export const DELETE = handle;
export const PATCH = handle;
