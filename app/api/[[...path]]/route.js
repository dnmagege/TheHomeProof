import { NextResponse } from 'next/server';
import { getSupabaseAdmin, getUserFromRequest } from '@/lib/supabaseAdmin';
import OpenAI from 'openai';
import Stripe from 'stripe';
import PDFDocument from 'pdfkit';
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'crypto';
import { getPromotionConfig, getPromotionalCheckoutPriceId } from '@/lib/promotion';
import { getPropertyEntitlement } from '@/lib/propertyEntitlements';
import { hasDuplicateUnitLabel, normalizeUnitLabel } from '@/lib/propertyHierarchy.mjs';
import { attachTenantRelationships, normalizeDraftTenantRoster, normalizeTenantRoster } from '@/lib/tenancyRelationships.mjs';
import { buildRentPeriods, isRentPeriodForTenancy, normalizeRentPeriod, summarizeRentPeriods } from '@/lib/rentLedger.mjs';
import { buildAgreementTemplate } from '@/lib/agreementWorkflow.mjs';
import { publicInventoryDocument, validateInventoryDocument } from '@/lib/inventoryData.mjs';
import {
  isDocumentCategory,
  sanitizeOriginalFilename,
  validateDocumentUpload,
} from '@/lib/documentVault.mjs';

export const runtime = 'nodejs';
export const maxDuration = 60;

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: '2022-11-15' }) : null;
const resendApiKey = process.env.RESEND_API_KEY;
const resendFromEmail = process.env.RESEND_FROM_EMAIL || 'no-reply@thehomeproof.co.uk';

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

async function linkedOccupantEmailMatches(admin, occupant, email) {
  if (!occupant?.user_id) return { matches: true, error: null };
  const { data: linkedProfile, error } = await admin
    .from('profiles')
    .select('email')
    .eq('id', occupant.user_id)
    .maybeSingle();
  return {
    matches: !error && Boolean(linkedProfile) && normalizeEmail(linkedProfile.email) === normalizeEmail(email),
    error,
  };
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
  if (eventKey) {
    const { data: existingEvent, error: existingEventError } = await admin.from('notifications')
      .select('id').eq('user_id', userId).eq('event_key', eventKey).maybeSingle();
    if (existingEventError) throw new Error(existingEventError.message);
    if (existingEvent) return;
  }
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
  const { error: notificationError } = await admin.from('notifications').insert({
    user_id: userId,
    type,
    message,
    event_key: eventKey || null,
    data,
    email_status: emailStatus,
    email_error: emailError,
    sent_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  if (notificationError && !(notificationError.code === '23505' && eventKey)) {
    throw new Error(notificationError.message);
  }
}

async function createDepositNotifications(admin, transaction, tenancy, amount) {
  const { data: occupants, error: occupantsError } = await admin.from('tenancy_occupants')
    .select('user_id').eq('tenancy_id', tenancy.id);
  if (occupantsError) throw new Error(occupantsError.message);
  const recipientIds = [...new Set([tenancy.tenant_id, ...(occupants || []).map((item) => item.user_id)]
    .filter((recipientId) => recipientId && recipientId !== transaction.created_by))];
  await Promise.all(recipientIds.map((recipientId) => createNotification(admin, {
    userId: recipientId,
    type: 'deposit_transaction_recorded',
    message: `Your landlord recorded a deposit ${transaction.transaction_type} transaction of £${Number(amount).toFixed(2)}.`,
    eventKey: `deposit_transaction:${transaction.id}:${recipientId}`,
    data: { transaction_id: transaction.id, tenancy_id: tenancy.id },
  })));
}

async function createDocumentNotification(admin, notification) {
  const { data: existing, error: existingError } = await admin.from('notifications')
    .select('id').eq('user_id', notification.userId).eq('event_key', notification.eventKey).maybeSingle();
  if (existingError) throw new Error(existingError.message);
  if (existing) return;
  const { data: settings, error: settingsError } = await admin.from('user_settings')
    .select('in_app_notifications').eq('user_id', notification.userId).maybeSingle();
  if (settingsError) throw new Error(settingsError.message);
  await createNotification(admin, notification);
  const { data: saved, error: savedError } = await admin.from('notifications')
    .select('id').eq('user_id', notification.userId).eq('event_key', notification.eventKey).maybeSingle();
  if (savedError) throw new Error(savedError.message);
  if (!saved && settings?.in_app_notifications !== false) {
    throw new Error('Document notification was not persisted');
  }
}

async function deliverTenancyInvitations(admin, user, tenancy, createdInvitations, invitationPlans) {
  const invitations = [];
  const warnings = [];
  const plansByEmail = new Map(invitationPlans.map((tenant) => [normalizeEmail(tenant.email), tenant]));

  for (const invitation of createdInvitations) {
    const tenant = plansByEmail.get(normalizeEmail(invitation.email));
    if (!tenant) throw new Error('Created invitation did not match a tenant recipient');

    const inviteLink = `${getAppBaseUrl()}/?inviteToken=${encodeURIComponent(tenant.token)}&inviteEmail=${encodeURIComponent(tenant.email)}`;
    let emailStatus = 'not_sent';
    let emailErrorMessage = null;
    let deliveryUpdate = {};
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
        deliveryUpdate = {
          email_status: 'sent',
          email_error: null,
          email_sent_at: new Date().toISOString(),
          sent_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
      } catch (emailError) {
        emailStatus = 'failed';
        emailErrorMessage = emailError.message;
        deliveryUpdate = {
          email_status: 'failed',
          email_error: emailErrorMessage,
          sent_at: null,
          updated_at: new Date().toISOString(),
        };
        warnings.push(`Could not email ${tenant.email}: ${emailErrorMessage}`);
      }
    } else {
      emailStatus = 'failed';
      emailErrorMessage = 'Email provider is not configured.';
      deliveryUpdate = {
        email_status: 'failed',
        email_error: emailErrorMessage,
        sent_at: null,
        updated_at: new Date().toISOString(),
      };
      warnings.push(`Email was not sent to ${tenant.email}: ${emailErrorMessage}`);
    }

    const { error: deliveryError } = await admin
      .from('tenancy_invitations')
      .update(deliveryUpdate)
      .eq('id', invitation.id);
    if (deliveryError) warnings.push(`Could not update email status for ${tenant.email}: ${deliveryError.message}`);

    await createNotification(admin, {
      userId: user.id,
      type: 'tenant_invitation_created',
      message: `Tenant invitation prepared for ${tenant.email}.`,
      eventKey: `landlord_invitation_created:${invitation.id}`,
      data: { invitation_id: invitation.id, tenancy_id: tenancy.id, email_status: emailStatus },
    });
    invitations.push({
      id: invitation.id,
      tenant_name: [tenant.first_name, tenant.last_name].filter(Boolean).join(' ').trim() || tenant.email,
      email: tenant.email,
      status: 'pending',
      email_status: emailStatus,
      email_error: emailErrorMessage,
      expires_at: invitation.expires_at,
      invite_link: inviteLink,
    });
  }

  return { invitations, warnings };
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

function inventoryFitsTenancyScope(inventory, tenancy, assignedRoomIds = new Set()) {
  if (!inventory || !tenancy) return false;
  if (inventory.tenancy_id && inventory.tenancy_id !== tenancy.id) return false;
  if (tenancy.scope === 'room') {
    return inventory.room_id
      ? assignedRoomIds.has(inventory.room_id)
      : Boolean(inventory.communal_area_id);
  }
  if (tenancy.scope === 'building') {
    return Boolean(tenancy.building_id && inventory.building_id === tenancy.building_id);
  }
  return inventory.property_id === tenancy.property_id
    || Boolean(tenancy.building_id && inventory.building_id === tenancy.building_id);
}

async function validateInventoryAssociation(admin, landlordId, {
  propertyId,
  tenancyId = null,
  roomId = null,
  communalAreaId = null,
  buildingId = null,
}, includeArchived = false) {
  let propertyQuery = admin
    .from('properties')
    .select('id, landlord_id, building_id, name, address_line1')
    .eq('id', propertyId)
    .eq('landlord_id', landlordId);
  if (!includeArchived) propertyQuery = propertyQuery.is('archived_at', null);
  const { data: property, error: propertyError } = await propertyQuery.maybeSingle();
  if (propertyError) throw new Error(propertyError.message);
  if (!property) throw new Error('Property not found or not authorized');
  if (buildingId && buildingId !== property.building_id) throw new Error('Building does not match the selected property');
  if (roomId && communalAreaId) throw new Error('Choose a room or a communal area, not both');

  if (roomId) {
    const { data: room, error } = await admin
      .from('rooms')
      .select('id, property_id')
      .eq('id', roomId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!room || room.property_id !== property.id) throw new Error('Room does not belong to the selected property');
  }

  if (communalAreaId) {
    const { data: area, error } = await admin
      .from('communal_areas')
      .select('id, property_id, building_id')
      .eq('id', communalAreaId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!area || (
      area.property_id !== property.id
      && (!property.building_id || area.building_id !== property.building_id)
    )) {
      throw new Error('Communal area does not belong to the selected property or building');
    }
  }

  let tenancy = null;
  if (tenancyId) {
    const { data, error } = await admin
      .from('tenancies')
      .select('id, property_id, building_id, landlord_id, scope')
      .eq('id', tenancyId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data || data.landlord_id !== landlordId || !(
      data.property_id === property.id
      || (data.scope === 'building' && property.building_id && data.building_id === property.building_id)
    )) {
      throw new Error('Tenancy does not belong to this landlord and property');
    }
    tenancy = data;
    if (data.scope === 'room') {
      if (!roomId && !communalAreaId) throw new Error('Room tenancy inventories must target an assigned room or communal area');
      if (roomId) {
        const { data: assignments, error: assignmentError } = await admin
          .from('tenancy_room_assignments')
          .select('id')
          .eq('tenancy_id', data.id)
          .eq('room_id', roomId)
          .limit(1);
        if (assignmentError) throw new Error(assignmentError.message);
        if (!assignments?.length) throw new Error('Room is not assigned to this tenancy');
      }
    }
  }

  return { property, tenancy, buildingId: property.building_id };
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
    'property_photos', 'property-photos', 'property-evidence', 'payment-evidence', 'receipts',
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

async function inspectDocumentStorageObject(admin, userId, fileReference) {
  let documentPath;
  try {
    [documentPath] = validateOwnedStorageReferences(userId, 'documents', [fileReference]);
  } catch (error) {
    throw new Error(error.message);
  }

  const { data: fileInfo, error: infoError } = await admin.storage.from('documents').info(documentPath);
  if (infoError || !fileInfo) {
    throw new Error(`Unable to verify uploaded document: ${infoError?.message || 'file not found'}`);
  }
  const { data: file, error: downloadError } = await admin.storage.from('documents').download(documentPath);
  if (downloadError || !file) {
    throw new Error(`Unable to inspect uploaded document: ${downloadError?.message || 'file not found'}`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mimeType = fileInfo.contentType || fileInfo.metadata?.mimetype || '';
  const size = Number(fileInfo.size ?? bytes.byteLength);
  const validationError = validateDocumentUpload({ mimeType, size, bytes });
  if (validationError) throw new Error(validationError);
  return {
    path: documentPath,
    mimeType: mimeType.toLowerCase().split(';')[0].trim(),
    size,
  };
}

async function inspectPaymentEvidenceStorageObject(admin, userId, fileReference) {
  const [paymentPath] = validateOwnedStorageReferences(userId, 'payment-evidence', [fileReference]);
  const { data: fileInfo, error: infoError } = await admin.storage.from('payment-evidence').info(paymentPath);
  if (infoError || !fileInfo) {
    throw new Error(`Unable to verify payment evidence: ${infoError?.message || 'file not found'}`);
  }
  const { data: file, error: downloadError } = await admin.storage.from('payment-evidence').download(paymentPath);
  if (downloadError || !file) {
    throw new Error(`Unable to inspect payment evidence: ${downloadError?.message || 'file not found'}`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const mimeType = fileInfo.contentType || fileInfo.metadata?.mimetype || '';
  const size = Number(fileInfo.size ?? bytes.byteLength);
  const validationError = validateDocumentUpload({ mimeType, size, bytes });
  if (validationError) throw new Error(validationError);
  return paymentPath;
}

async function documentIsAccessibleToUser(admin, document, userId) {
  if ((document.owner_id || document.user_id) === userId || document.user_id === userId) return true;
  if (document.archived_at) return false;
  const { data, error } = await admin
    .from('document_shares')
    .select('id')
    .eq('document_id', document.id)
    .eq('recipient_id', userId)
    .is('revoked_at', null)
    .limit(1);
  if (error) throw new Error(error.message);
  return Boolean(data?.length);
}

function documentResponse(document, fileUrl, history = {}) {
  const { file_path, file_url, ...safeDocument } = document;
  return { ...safeDocument, file_url: fileUrl, ...history };
}

async function documentMatchesTenancy(admin, document, tenancy) {
  if (document.tenancy_id && document.tenancy_id !== tenancy.id) return false;
  if (!document.property_id) return true;
  if (document.property_id === tenancy.property_id) return true;
  if (document.building_id && document.building_id === tenancy.building_id) return true;
  const propertyIds = [document.property_id, tenancy.property_id].filter(Boolean);
  if (!propertyIds.length) return false;
  const { data: properties, error } = await admin.from('properties')
    .select('id,landlord_id,building_id').in('id', propertyIds);
  if (error) throw new Error(error.message);
  const documentProperty = properties?.find((property) => property.id === document.property_id);
  const tenancyProperty = properties?.find((property) => property.id === tenancy.property_id);
  return Boolean(documentProperty?.building_id
    && documentProperty.landlord_id === tenancy.landlord_id
    && (documentProperty.building_id === tenancy.building_id
      || documentProperty.building_id === tenancyProperty?.building_id));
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
  const finished = new Promise((resolve, reject) => {
    doc.once('end', resolve);
    doc.once('error', reject);
  });
  doc.on('data', (chunk) => chunks.push(chunk));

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

  await finished;
  return Buffer.concat(chunks);
}

async function createAgreementPdfBuffer({ contract, tenancy, landlordName, signatures = [] }) {
  const doc = new PDFDocument({ size: 'A4', margin: 50 });
  const chunks = [];
  doc.on('data', (chunk) => chunks.push(chunk));
  doc.fontSize(20).text('Tenancy Agreement', { align: 'center' });
  doc.moveDown();
  doc.fontSize(11).text(`Agreement ID: ${contract.id}`);
  doc.text(`Tenancy ID: ${contract.tenancy_id}`);
  doc.text(`Version: ${contract.version || 1}`);
  doc.text(`Landlord: ${landlordName || 'Not provided'}`);
  doc.text(`Status: ${contract.status}`);
  doc.moveDown();
  doc.fontSize(10).text(String(contract.issued_content?.text || contract.draft_text || contract.raw_text || ''), { width: 495 });
  doc.moveDown();
  doc.fontSize(13).text('Electronic signing record');
  doc.moveDown(0.5);
  for (const signature of signatures) {
    const signerName = signature.signature_name || signature.signer_name || 'Pending signer';
    const timestamp = signature.signed_at || signature.declined_at || 'Pending';
    doc.fontSize(10).text(`${signature.signer_role === 'landlord' ? 'Landlord' : 'Tenant / occupant'}: ${signerName} — ${signature.status} — ${timestamp}`);
    if (signature.status === 'declined' && signature.decline_reason) {
      doc.text(`Decline reason: ${signature.decline_reason}`, { indent: 12, width: 480 });
    }
  }
  doc.moveDown();
  doc.fontSize(9).text('Typed electronic signatures and consent records are stored in the agreement audit history. This document is not a third-party e-signature provider certificate.');
  const finished = new Promise((resolve, reject) => {
    doc.on('end', resolve);
    doc.on('error', reject);
  });
  doc.end();
  await finished;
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

async function activateDraftTenancy(admin, user, tenancyId) {
  const { data: draft, error: draftError } = await admin
    .from('tenancies')
    .select('*')
    .eq('id', tenancyId)
    .maybeSingle();
  if (draftError) return { error: draftError.message, status: 500 };
  if (!draft || draft.landlord_id !== user.id) return { error: 'Tenancy not found or not authorized', status: 404 };
  if (draft.status !== 'draft') return { error: 'Only draft tenancies can be activated', status: 409 };

  let tenants;
  try {
    tenants = normalizeTenantRoster(draft.draft_occupants || []);
  } catch (validationError) {
    return { error: validationError.message, status: 400 };
  }
  const invitationPlans = tenants.map((tenant) => ({
    ...tenant,
    token: createInvitationToken(),
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  }));
  const { data: activated, error: activationError } = await admin.rpc('activate_draft_tenancy', {
    p_tenancy_id: draft.id,
    p_landlord_id: user.id,
    p_invitation_plans: invitationPlans.map((tenant) => ({
      email: tenant.email,
      token_hash: hashInvitationToken(tenant.token),
      expires_at: tenant.expires_at,
    })),
  });
  if (activationError) {
    const status = activationError.code === '42501'
      ? 403
      : activationError.code === '23505'
        ? 409
        : 400;
    return { error: activationError.message || 'Could not activate draft tenancy', status };
  }
  if (!activated?.tenancy || activated.tenancy.status !== 'active'
    || !Array.isArray(activated.occupants) || !Array.isArray(activated.invitations)) {
    return { error: 'Draft activation returned an invalid result', status: 500 };
  }

  const { invitations, warnings } = await deliverTenancyInvitations(
    admin,
    user,
    activated.tenancy,
    activated.invitations,
    invitationPlans
  );
  return {
    data: {
      tenancy: activated.tenancy,
      occupants: activated.occupants,
      invitations,
      warning: warnings.join(' ') || null,
    },
  };
}

export async function OPTIONS() {
  return corsHeaders(new NextResponse(null, { status: 200 }));
}

// ---------------- AI HELPERS ----------------

async function inventoryPhotoDataUrls(admin, photoPaths) {
  const allowedTypes = new Set(['image/jpeg', 'image/png', 'image/webp']);
  const maxTotalBytes = 20 * 1024 * 1024;
  let totalBytes = 0;
  const dataUrls = [];

  for (const photoPath of photoPaths) {
    const { data, error } = await admin.storage.from('property-evidence').download(photoPath);
    if (error || !data) throw new Error(`Unable to read inventory photo: ${error?.message || 'missing file'}`);
    const contentType = data.type.toLowerCase();
    if (!allowedTypes.has(contentType)) throw new Error('Inventory photos must be JPEG, PNG, or WebP images');
    const bytes = Buffer.from(await data.arrayBuffer());
    totalBytes += bytes.byteLength;
    if (totalBytes > maxTotalBytes) throw new Error('Combined inventory photos must be 20 MB or smaller for AI analysis');
    dataUrls.push(`data:${contentType};base64,${bytes.toString('base64')}`);
  }

  return dataUrls;
}

async function aiInventoryFromPhotos(photoInputs) {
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
    ...photoInputs.map((url) => ({ type: 'image_url', image_url: { url } })),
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
      const { data: invitation, error: invitationError } = await getSupabaseAdmin()
        .from('tenancy_invitations')
        .select('id, tenancy_id, occupant_id, email, status, expires_at, created_by')
        .eq('token_hash', hashInvitationToken(token))
        .maybeSingle();
      if (invitationError) return json({ error: invitationError.message }, 500);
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
      const occupantEmailCheck = await linkedOccupantEmailMatches(getSupabaseAdmin(), occupant, invitation.email);
      if (occupantEmailCheck.error) return json({ error: occupantEmailCheck.error.message }, 500);
      if (!tenancy || tenancy.landlord_id !== invitation.created_by || !tenancyIsActive(tenancy)
        || !occupant || occupant.tenancy_id !== tenancy.id
        || !occupantEmailCheck.matches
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
        const { data: validInvitation, error: invitationError } = await admin
          .from('tenancy_invitations')
          .select('id, tenancy_id, occupant_id, email, status, expires_at, created_by')
          .eq('token_hash', hashInvitationToken(inviteToken))
          .maybeSingle();
        if (invitationError) return json({ error: invitationError.message }, 500);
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
        if (occupant.user_id) {
          return json({ error: 'This invitation is linked to an existing account. Sign in to accept it.' }, 409);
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
      const { error: roleError } = await admin.from('profile_roles').insert({ user_id: data.user.id, role });
      if (roleError) {
        await admin.auth.admin.deleteUser(data.user.id);
        console.error('Role membership creation failed during signup', roleError);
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
          await sendEmailWithResend({
            to: email,
            from: resendFromEmail,
            subject: 'HomeProof password reset',
            text: `Reset your HomeProof password by clicking this link: ${actionLink}`,
            html: `<p>Reset your HomeProof password by clicking the link below:</p><p><a href="${actionLink}">Reset password</a></p>`,
          });
          return json({ success: true, source: 'resend' });
        } catch (err) {
          console.error('[RECOVERY] Resend send failed, attempting Supabase fallback:', err.message);
        }
      }

      try {
        const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
        if (!supabaseUrl || !serviceKey) {
          return json({ error: 'Email recovery service is not fully configured' }, 500);
        }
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
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const { data: primaryTenancies, error: primaryTenancyError } = await admin
          .from('tenancies').select('id').eq('tenant_id', user.id);
        if (primaryTenancyError) return json({ error: primaryTenancyError.message }, 500);
        const tenancyIds = [...new Set([
          ...(occupancy || []).map((item) => item.tenancy_id),
          ...(primaryTenancies || []).map((item) => item.id),
        ].filter(Boolean))];
        if (tenancyIds.length === 0) {
          return tenancyId
            ? json({ error: 'Tenancy not found or not linked to this account' }, 404)
            : json({ ledger: [] });
        }
        if (tenancyId && !tenancyIds.includes(tenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        tenancyQuery = tenancyQuery.in('id', tenancyIds);
      }
      const { data: tenancies, error: tenancyError } = await tenancyQuery;
      if (tenancyError) return json({ error: tenancyError.message }, 500);

      const rows = [];
      for (const tenancy of tenancies || []) {
        const { data: payments, error: paymentError } = await admin
          .from('payments')
          .select('*')
          .eq('tenancy_id', tenancy.id)
          .order('payment_date', { ascending: false });
        if (paymentError) return json({ error: paymentError.message }, 500);
        const tenancyPayments = payments || [];
        const periodRows = buildRentPeriods({ tenancy, payments: tenancyPayments });
        const summary = summarizeRentPeriods(periodRows);
        const recorded = tenancyPayments.filter((payment) => payment.status !== 'rejected' && payment.status !== 'cancelled');
        const totalConfirmed = tenancyPayments
          .filter((payment) => payment.status === 'approved')
          .reduce((sum, payment) => sum + Number(payment.amount || 0), 0);
        rows.push({
          tenancy_id: tenancy.id,
          property_id: tenancy.property_id,
          rent_amount: tenancy.rent_amount,
          rent_frequency: tenancy.rent_frequency || 'monthly',
          rent_due_day: tenancy.rent_due_day || null,
          rent_change_history: tenancy.rent_change_history || [],
          total_confirmed_paid: totalConfirmed,
          outstanding_balance: summary.outstanding_balance,
          overdue_balance: summary.overdue_balance,
          next_payment_due: summary.next_payment_due,
          arrears: summary.overdue_balance > 0,
          period_rows: periodRows,
          payment_history: recorded.map((payment) => ({
            id: payment.id,
            amount: payment.amount,
            payment_date: payment.payment_date,
            reference: payment.payer_id === user.id || profile?.role === 'landlord' ? payment.reference : null,
            status: payment.status,
            confirmed: payment.status === 'approved',
            rent_period: payment.rent_period,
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
        .select('tenancy_id, first_name, last_name, email, is_lead, user_id')
        .eq('user_id', user.id);
      const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
      const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
      if (tenancyIds.length === 0) {
        if (requestedTenancyId) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        return json({ tenant: { name: profile.name || user.email }, tenancy: null, property: null, landlord: null, room: null, inspections: [], maintenance: [], unread_messages: 0, unread_notifications: 0 });
      }

      const { data: tenancies, error: tenancyError } = await admin.from('tenancies').select('*').in('id', tenancyIds).order('created_at', { ascending: false });
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
      const tenancy = requestedTenancyId
        ? (tenancies || []).find((item) => item.id === requestedTenancyId)
        : (tenancies || []).find(tenancyIsActive) || tenancies?.[0] || null;
      if (!tenancy) return json({ tenant: { name: profile.name || user.email }, tenancy: null, property: null, landlord: null, room: null, inspections: [], maintenance: [], unread_messages: 0, unread_notifications: 0 });

      const [{ data: property, error: propertyError }, { data: building, error: buildingError }, { data: landlord, error: landlordError }, { data: assignments, error: assignmentsError }, { data: inspections, error: inspectionsError }, { data: maintenance, error: maintenanceError }, { count: unreadMessages, error: messageError }, { count: unreadNotifications, error: notificationError }] = await Promise.all([
        tenancy.property_id
          ? admin.from('properties').select('*').eq('id', tenancy.property_id).eq('landlord_id', tenancy.landlord_id).maybeSingle()
          : Promise.resolve({ data: null }),
        tenancy.building_id
          ? admin.from('buildings').select('id,name,address_line1,address_line2,city,postcode,photo_urls').eq('id', tenancy.building_id).eq('landlord_id', tenancy.landlord_id).maybeSingle()
          : Promise.resolve({ data: null }),
        admin.from('profiles').select('id,name,email,phone').eq('id', tenancy.landlord_id).maybeSingle(),
        admin.from('tenancy_room_assignments').select('room_id, ended_at, rooms(id,name,room_type,property_id)').eq('tenancy_id', tenancy.id),
        tenancyIsActive(tenancy)
          ? admin.from('inspections').select('*').eq('tenancy_id', tenancy.id).gte('scheduled_at', new Date().toISOString()).neq('status', 'cancelled').order('scheduled_at', { ascending: true }).limit(10)
          : Promise.resolve({ data: [], error: null }),
        tenancyIsActive(tenancy)
          ? admin.from('maintenance_requests').select('*').eq('tenancy_id', tenancy.id).neq('status', 'closed').neq('status', 'resolved').order('created_at', { ascending: false }).limit(20)
          : Promise.resolve({ data: [], error: null }),
        admin.from('messages').select('id', { count: 'exact', head: true }).eq('tenancy_id', tenancy.id).eq('recipient_id', user.id).is('read_at', null),
        admin.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', user.id).is('read_at', null),
      ]);
      const queryError = [propertyError, buildingError, landlordError, assignmentsError, inspectionsError, maintenanceError, messageError, notificationError].find(Boolean);
      if (queryError) return json({ error: queryError.message }, 500);
      const validAssignments = (assignments || []).filter((assignment) => (
        assignment.rooms?.property_id === tenancy.property_id
      ));
      const room = validAssignments.find((assignment) => assignment.ended_at == null)?.rooms
        || validAssignments?.[0]?.rooms || null;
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
        landlord: landlord ? { id: landlord.id, name: landlord.name, email: landlord.email, phone: landlord.phone } : null,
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
        .select('id,tenancy_id,user_id,first_name,last_name,email,is_lead')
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
      const propertyIds = [...new Set((tenancies || []).map((tenancy) => tenancy.property_id).filter(Boolean))];
      const buildingIds = [...new Set((tenancies || []).map((tenancy) => tenancy.building_id).filter(Boolean))];
      const landlordIds = [...new Set((tenancies || []).map((tenancy) => tenancy.landlord_id).filter(Boolean))];
      const tenancyIdsForDetails = (tenancies || []).map((tenancy) => tenancy.id);
      const [
        { data: properties, error: propertiesError },
        { data: buildings, error: buildingsError },
        { data: landlords, error: landlordsError },
        { data: allOccupants, error: allOccupantsError },
        { data: roomAssignments, error: roomAssignmentsError },
        { data: agreements, error: agreementsError },
      ] = await Promise.all([
        propertyIds.length
          ? admin.from('properties').select('id,name,address_line1,address_line2,city,postcode,unit_name,building_id,photo_urls,landlord_id').in('id', propertyIds)
          : Promise.resolve({ data: [], error: null }),
        buildingIds.length
          ? admin.from('buildings').select('id,name,address_line1,address_line2,city,postcode,photo_urls,landlord_id').in('id', buildingIds)
          : Promise.resolve({ data: [], error: null }),
        landlordIds.length
          ? admin.from('profiles').select('id,name,email,phone').in('id', landlordIds)
          : Promise.resolve({ data: [], error: null }),
        tenancyIdsForDetails.length
          ? admin.from('tenancy_occupants').select('id,tenancy_id,user_id,first_name,last_name,email,is_lead').in('tenancy_id', tenancyIdsForDetails)
          : Promise.resolve({ data: [], error: null }),
        tenancyIdsForDetails.length
          ? admin.from('tenancy_room_assignments').select('tenancy_id,room_id,ended_at,rooms(id,name,room_type,property_id)').in('tenancy_id', tenancyIdsForDetails)
          : Promise.resolve({ data: [], error: null }),
        tenancyIdsForDetails.length
          ? admin.from('contracts').select('id,tenancy_id,status,created_at').in('tenancy_id', tenancyIdsForDetails).order('created_at', { ascending: false })
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (propertiesError || buildingsError || landlordsError || allOccupantsError || roomAssignmentsError || agreementsError) {
        return json({ error: propertiesError?.message || buildingsError?.message || landlordsError?.message || allOccupantsError?.message || roomAssignmentsError?.message || agreementsError?.message }, 500);
      }
      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const buildingById = new Map((buildings || []).map((building) => [building.id, building]));
      for (const tenancy of tenancies || []) {
        const propertyCandidate = propertyById.get(tenancy.property_id);
        const buildingCandidate = buildingById.get(tenancy.building_id);
        const property = propertyCandidate?.landlord_id === tenancy.landlord_id ? propertyCandidate : null;
        const building = buildingCandidate?.landlord_id === tenancy.landlord_id ? buildingCandidate : null;
        if ((tenancy.property_id && (!property || property.landlord_id !== tenancy.landlord_id))
          || (tenancy.building_id && (!building || building.landlord_id !== tenancy.landlord_id))
          || (property && tenancy.building_id && property.building_id !== tenancy.building_id)) {
          return json({ error: 'Tenancy property relationship is inconsistent' }, 409);
        }
      }
      const occupantIds = [...new Set((allOccupants || []).map((occupant) => occupant.user_id).filter(Boolean))];
      const { data: occupantProfiles, error: occupantProfilesError } = occupantIds.length
        ? await admin.from('profiles').select('id,name,phone').in('id', occupantIds)
        : { data: [], error: null };
      if (occupantProfilesError) return json({ error: occupantProfilesError.message }, 500);
      const profileById = new Map((occupantProfiles || []).map((item) => [item.id, item]));
      const propertyRows = await Promise.all((properties || []).map((property) => signPropertyPhotos(admin, property)));
      const buildingRows = await Promise.all((buildings || []).map((building) => signPropertyPhotos(admin, building)));
      const attachedTenancies = attachTenantRelationships(tenancies || [], occupancy || [], propertyRows, buildingRows, landlords || []);
      return json({
        tenancies: attachedTenancies.map((tenancy) => ({
          ...tenancy,
          occupants: (allOccupants || [])
            .filter((occupant) => occupant.tenancy_id === tenancy.id)
            .map((occupant) => ({
              ...occupant,
              name: profileById.get(occupant.user_id)?.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' ').trim(),
              phone: profileById.get(occupant.user_id)?.phone || null,
            })),
          rooms: (roomAssignments || [])
            .filter((assignment) => assignment.tenancy_id === tenancy.id)
            .filter((assignment) => assignment.rooms?.property_id === tenancy.property_id)
            .map((assignment) => ({ ...assignment.rooms, ended_at: assignment.ended_at }))
            .filter(Boolean),
          agreements: (agreements || []).filter((agreement) => agreement.tenancy_id === tenancy.id),
        })),
      });
    }

    if (path === 'me/role' && method === 'POST') {
      const body = await request.json();
      const requestedRole = String(body?.role || '');
      if (!['landlord', 'tenant'].includes(requestedRole)) {
        return json({ error: 'Role must be landlord or tenant' }, 400);
      }

      if (requestedRole !== profile?.role) {
        const { data: membership, error: membershipError } = await admin
          .from('profile_roles')
          .select('role')
          .eq('user_id', user.id)
          .eq('role', requestedRole)
          .maybeSingle();
        if (membershipError) return json({ error: membershipError.message }, 500);
        if (!membership) return json({ error: 'This account is not associated with that role' }, 403);

        const { error: roleUpdateError } = await admin
          .from('profiles')
          .update({ role: requestedRole })
          .eq('id', user.id);
        if (roleUpdateError) return json({ error: roleUpdateError.message }, 500);
      }

      const { data: roleRows, error: roleRowsError } = await admin
        .from('profile_roles')
        .select('role')
        .eq('user_id', user.id);
      if (roleRowsError) return json({ error: roleRowsError.message }, 500);
      const roles = [...new Set([profile?.role, requestedRole, ...(roleRows || []).map((row) => row.role)].filter(Boolean))];
      return json({ profile: { ...profile, role: requestedRole, roles } });
    }

    if (path === 'me' && method === 'GET') {
      const { data: roleRows, error: roleRowsError } = await admin
        .from('profile_roles')
        .select('role')
        .eq('user_id', user.id);
      if (roleRowsError) return json({ error: roleRowsError.message }, 500);
      const roles = [...new Set([profile?.role, ...(roleRows || []).map((row) => row.role)].filter(Boolean))];
      return json({
        user: { id: user.id, email: user.email, user_metadata: user.user_metadata },
        profile: { ...profile, roles },
      });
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
      const propertyRows = data || [];
      const buildingIds = [...new Set(propertyRows.map((property) => property.building_id).filter(Boolean))];
      const { data: buildings, error: buildingsError } = buildingIds.length
        ? await admin.from('buildings').select('id, name, address_line1, city, postcode').in('id', buildingIds)
        : { data: [], error: null };
      if (buildingsError) return json({ error: buildingsError.message }, 500);
      const buildingsById = new Map((buildings || []).map((building) => [building.id, building]));
      return json({
        properties: await Promise.all(propertyRows.map((property) => signPropertyPhotos(admin, {
          ...property,
          building: property.building_id ? buildingsById.get(property.building_id) || null : null,
        }))),
      });
    }

    if (path === 'properties' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create properties' }, 403);
      await ensurePropertyCreationAllowed(admin, user.id);
      const body = await request.json();
      const buildingId = body.building_id || null;
      if (buildingId) {
        const { data: building, error: buildingError } = await admin.from('buildings')
          .select('id')
          .eq('id', buildingId)
          .eq('landlord_id', user.id)
          .is('archived_at', null)
          .maybeSingle();
        if (buildingError) return json({ error: buildingError.message }, 500);
        if (!building) return json({ error: 'Building not found, archived, or not authorized' }, 403);
      }
      const propertyName = String(body.unit_name || body.name || '').trim();
      if (buildingId && !propertyName) return json({ error: 'Unit name required' }, 400);
      if (buildingId) {
        const { data: existingUnits, error: unitsError } = await admin.from('properties')
          .select('id, name, unit_name')
          .eq('building_id', buildingId)
          .is('archived_at', null);
        if (unitsError) return json({ error: unitsError.message }, 500);
        if (hasDuplicateUnitLabel(existingUnits || [], propertyName)) {
          return json({ error: 'A unit with this name already exists in the building' }, 409);
        }
      }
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
          building_id: buildingId,
          management_mode: buildingId ? 'building_unit' : 'standalone',
          name: propertyName || null,
          unit_name: buildingId ? propertyName : body.unit_name || body.name || null,
          property_type: body.property_type || (buildingId ? 'flat_unit' : null),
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
      const [{ data: properties, error: propertiesError }, { data: communalAreas, error: communalError }] = await Promise.all([
        admin.from('properties').select('*').eq('building_id', building.id).eq('landlord_id', user.id).is('archived_at', null).order('created_at', { ascending: false }),
        admin.from('communal_areas').select('*').eq('building_id', building.id).order('created_at', { ascending: false }),
      ]);
      if (propertiesError || communalError) return json({ error: propertiesError?.message || communalError?.message }, 500);
      const propertyIds = (properties || []).map((property) => property.id);
      const { data: rooms, error: roomsError } = propertyIds.length
        ? await admin.from('rooms').select('*').in('property_id', propertyIds).is('archived_at', null).order('created_at', { ascending: true })
        : { data: [], error: null };
      if (roomsError) return json({ error: roomsError.message }, 500);
      const roomsByProperty = new Map();
      for (const room of rooms || []) {
        const linked = roomsByProperty.get(room.property_id) || [];
        linked.push(room);
        roomsByProperty.set(room.property_id, linked);
      }
      return json({
        building,
        properties: (properties || []).map((property) => ({ ...property, rooms: roomsByProperty.get(property.id) || [] })),
        communal_areas: communalAreas || [],
      });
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
        const { data: propertyIds, error: propertyIdsError } = await admin.from('properties').select('id').eq('landlord_id', user.id).is('archived_at', null);
        if (propertyIdsError) return json({ error: propertyIdsError.message }, 500);
        const ids = (propertyIds || []).map((item) => item.id);
        if (ids.length === 0) return json({ rooms: [] });
        q = q.in('property_id', ids).is('archived_at', null);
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
      const { data: property, error: propertyError } = await admin.from('properties').select('id').eq('id', body.property_id).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (!property) return json({ error: 'Property not found, archived, or not authorized' }, 403);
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
      const { data: room } = await admin.from('rooms').select('*, properties!inner(landlord_id)').eq('id', roomMatch[1]).is('archived_at', null).maybeSingle();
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
      const { data: room } = await admin.from('rooms').select('*, properties!inner(landlord_id)').eq('id', roomMatch[1]).is('archived_at', null).maybeSingle();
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
        const { data: tenancies, error: tenancyError } = await admin.from('tenancies').select('id,property_id,building_id,landlord_id,scope,status,end_date').in('id', tenancyIds);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const requestedBuildingId = buildingId;
        const requestedPropertyId = propertyId;
        let activeTenancies = (tenancies || []).filter(tenancyIsActive);
        if (requestedBuildingId) {
          activeTenancies = activeTenancies.filter((item) => item.building_id === requestedBuildingId);
        }
        let requestedProperty = null;
        if (requestedPropertyId) {
          const { data: property, error: propertyError } = await admin
            .from('properties')
            .select('id,building_id,landlord_id')
            .eq('id', requestedPropertyId)
            .maybeSingle();
          if (propertyError) return json({ error: propertyError.message }, 500);
          requestedProperty = property;
          if (!requestedProperty) return json({ communal_areas: [] });
          activeTenancies = activeTenancies.filter((item) => (
            (item.property_id === requestedProperty.id && item.landlord_id === requestedProperty.landlord_id)
            || (item.scope === 'building' && item.building_id === requestedProperty.building_id && item.landlord_id === requestedProperty.landlord_id)
          ));
        }
        if (!activeTenancies.length) return json({ communal_areas: [] });
        const propertyIds = [...new Set([
          ...activeTenancies.map((item) => item.property_id).filter(Boolean),
          ...(requestedProperty ? [requestedProperty.id] : []),
        ])];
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
      const [{ data: ownedBuildingRows, error: buildingIdsError }, { data: ownedPropertyRows, error: propertyIdsError }] = await Promise.all([
        admin.from('buildings').select('id').eq('landlord_id', user.id).is('archived_at', null),
        admin.from('properties').select('id').eq('landlord_id', user.id).is('archived_at', null),
      ]);
      if (buildingIdsError || propertyIdsError) return json({ error: buildingIdsError?.message || propertyIdsError?.message }, 500);
      const ownedBuildingIds = (ownedBuildingRows || []).map((building) => building.id);
      const ownedPropertyIds = (ownedPropertyRows || []).map((property) => property.id);
      const ownerClauses = [];
      if (ownedBuildingIds.length) ownerClauses.push(`building_id.in.(${ownedBuildingIds.join(',')})`);
      if (ownedPropertyIds.length) ownerClauses.push(`property_id.in.(${ownedPropertyIds.join(',')})`);
      if (!ownerClauses.length) return json({ communal_areas: [] });
      q = q.or(ownerClauses.join(','));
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
        const { data: building, error: buildingError } = await admin.from('buildings').select('id').eq('id', body.building_id).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
        if (buildingError) return json({ error: buildingError.message }, 500);
        if (!building) return json({ error: 'Building not found, archived, or not authorized' }, 403);
      }
      if (body.property_id) {
        const { data: property, error: propertyError } = await admin.from('properties').select('id').eq('id', body.property_id).eq('landlord_id', user.id).is('archived_at', null).maybeSingle();
        if (propertyError) return json({ error: propertyError.message }, 500);
        if (!property) return json({ error: 'Property not found, archived, or not authorized' }, 403);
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
      const { data: inventoriesLinked, error: inventoriesLinkedError } = await admin
        .from('inventories')
        .select('*')
        .eq('property_id', id)
        .order('created_at', { ascending: false });
      if (inventoriesLinkedError) return json({ error: inventoriesLinkedError.message }, 500);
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
          ? await admin.from('inventory_shares').select('inventory_id, tenancy_id').in('tenancy_id', tenancyIds).is('revoked_at', null)
          : { data: [], error: null };
        if (sharesError) return json({ error: sharesError.message }, 500);
        const sharedPairs = new Set((shares || []).map((share) => `${share.inventory_id}:${share.tenancy_id}`));
        const { data: inventoryAssignments, error: inventoryAssignmentsError } = tenancyIds.length
          ? await admin.from('tenancy_room_assignments')
            .select('tenancy_id, room_id')
            .in('tenancy_id', tenancyIds)
            .is('ended_at', null)
          : { data: [], error: null };
        if (inventoryAssignmentsError) return json({ error: inventoryAssignmentsError.message }, 500);
        const assignedRoomIdsByTenancy = new Map();
        for (const assignment of inventoryAssignments || []) {
          const roomIds = assignedRoomIdsByTenancy.get(assignment.tenancy_id) || new Set();
          roomIds.add(assignment.room_id);
          assignedRoomIdsByTenancy.set(assignment.tenancy_id, roomIds);
        }
        inventories = (inventoriesLinked || []).filter((inventory) =>
          (tenancies || []).some((tenancy) =>
            sharedPairs.has(`${inventory.id}:${tenancy.id}`)
            && inventoryFitsTenancyScope(inventory, tenancy, assignedRoomIdsByTenancy.get(tenancy.id))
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
        return {
          ...inventory,
          ai_inventory_json: profile?.role === 'tenant'
            ? publicInventoryDocument(inventory.ai_inventory_json)
            : inventory.ai_inventory_json,
          photos_json: photos,
          photos,
        };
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
      const { data: existing, error: existingError } = await admin.from('properties').select('landlord_id, building_id, unit_name, name, address_line1, address_line2, city, postcode, country, photo_urls, property_type, bedrooms, bathrooms, floor_count, description, area_sqm').eq('id', id).maybeSingle();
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
      const nextName = body.name !== undefined ? String(body.name).trim() : existing.name;
      const nextUnitName = String(body.unit_name !== undefined ? body.unit_name : (existing.building_id ? nextName : existing.unit_name || nextName)).trim();
      if (existing.building_id && normalizeUnitLabel(nextUnitName) !== normalizeUnitLabel(existing.unit_name || existing.name)) {
        const { data: siblingUnits, error: siblingUnitsError } = await admin.from('properties')
          .select('id, name, unit_name')
          .eq('building_id', existing.building_id)
          .neq('id', id)
          .is('archived_at', null);
        if (siblingUnitsError) return json({ error: siblingUnitsError.message }, 500);
        if (hasDuplicateUnitLabel(siblingUnits || [], nextUnitName)) {
          return json({ error: 'A unit with this name already exists in the building' }, 409);
        }
      }
      const updates = {
        name: nextName,
        ...(existing.building_id ? { unit_name: nextUnitName } : {}),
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
      const [propertyResult, buildingResult, occupantResult, roomResult, agreementResult] = await Promise.all([
        propertyIds.length
          ? admin.from('properties').select('id,name,address_line1,address_line2,city,postcode,unit_name,building_id').in('id', propertyIds).eq('landlord_id', user.id)
          : Promise.resolve({ data: [] }),
        buildingIds.length
          ? admin.from('buildings').select('id,name,address_line1,address_line2,city,postcode').in('id', buildingIds).eq('landlord_id', user.id)
          : Promise.resolve({ data: [] }),
        tenancyIds.length
          ? admin.from('tenancy_occupants').select('id,tenancy_id,user_id,first_name,last_name,email,is_lead').in('tenancy_id', tenancyIds)
          : Promise.resolve({ data: [] }),
        tenancyIds.length
          ? admin.from('tenancy_room_assignments').select('tenancy_id,room_id,ended_at,rooms(id,name,room_type)').in('tenancy_id', tenancyIds)
          : Promise.resolve({ data: [] }),
        tenancyIds.length
          ? admin.from('contracts').select('id,tenancy_id,status,created_at').in('tenancy_id', tenancyIds).order('created_at', { ascending: false })
          : Promise.resolve({ data: [] }),
      ]);
      const queryError = [propertyResult.error, buildingResult.error, occupantResult.error, roomResult.error, agreementResult.error].find(Boolean);
      if (queryError) return json({ error: queryError.message }, 500);
      const properties = propertyResult.data;
      const buildings = buildingResult.data;
      const occupants = occupantResult.data;
      const occupantUserIds = [...new Set((occupants || []).map((occupant) => occupant.user_id).filter(Boolean))];
      const { data: occupantProfiles, error: occupantProfilesError } = occupantUserIds.length
        ? await admin.from('profiles').select('id,name,phone').in('id', occupantUserIds)
        : { data: [], error: null };
      if (occupantProfilesError) return json({ error: occupantProfilesError.message }, 500);
      const profileById = new Map((occupantProfiles || []).map((item) => [item.id, item]));
      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const buildingById = new Map((buildings || []).map((building) => [building.id, building]));
      const occupantsByTenancy = new Map();
      for (const occupant of occupants || []) {
        const current = occupantsByTenancy.get(occupant.tenancy_id) || [];
        current.push({
          ...occupant,
          name: profileById.get(occupant.user_id)?.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' ').trim(),
          phone: profileById.get(occupant.user_id)?.phone || null,
        });
        occupantsByTenancy.set(occupant.tenancy_id, current);
      }

      return json({
        tenancies: rows.map((tenancy) => {
          const property = propertyById.get(tenancy.property_id) || null;
          const building = buildingById.get(tenancy.building_id) || null;
          return {
            ...tenancy,
            property,
            building,
            property_label: property?.name || property?.address_line1 || null,
            building_label: building?.name || null,
            occupants: occupantsByTenancy.get(tenancy.id) || [],
            rooms: (roomResult.data || [])
              .filter((assignment) => assignment.tenancy_id === tenancy.id)
              .map((assignment) => ({ ...assignment.rooms, ended_at: assignment.ended_at }))
              .filter(Boolean),
            agreements: (agreementResult.data || []).filter((agreement) => agreement.tenancy_id === tenancy.id),
          };
        }),
      });
    }

    if (path === 'tenancies' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create tenancies' }, 403);
      const body = await request.json();
      const rawScope = String(body.scope || 'standalone');
      const scope = rawScope === 'whole_property' ? 'standalone' : rawScope;
      const requestedStatus = body.status || 'active';
      const allowedScopes = ['standalone', 'flat_unit', 'building', 'room'];
      if (!allowedScopes.includes(scope)) return json({ error: 'Invalid tenancy scope' }, 400);
      if (!['active', 'draft'].includes(requestedStatus)) return json({ error: 'Tenancies can only be created as active or draft' }, 400);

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

      const roomIds = scope === 'room'
        ? [...new Set((Array.isArray(body.room_ids) ? body.room_ids : []).map((id) => String(id)).filter(Boolean))]
        : [];
      const rentAmount = body.rent_amount == null || body.rent_amount === '' ? null : Number(body.rent_amount);
      const depositAmount = body.deposit_amount == null || body.deposit_amount === '' ? null : Number(body.deposit_amount);
      if ((rentAmount !== null && (!Number.isFinite(rentAmount) || rentAmount < 0))
        || (depositAmount !== null && (!Number.isFinite(depositAmount) || depositAmount < 0))) {
        return json({ error: 'Rent and deposit amounts must be valid non-negative numbers' }, 400);
      }

      if (requestedStatus === 'draft') {
        let draftOccupants;
        try {
          const draftTenants = Array.isArray(body.tenants)
            ? body.tenants
            : (body.tenant_email ? [{ first_name: body.first_name || '', last_name: body.last_name || '', email: body.tenant_email, is_lead: true }] : []);
          draftOccupants = normalizeDraftTenantRoster(draftTenants);
        } catch (validationError) {
          return json({ error: validationError.message }, 400);
        }

        const { data: draftResult, error: draftError } = await admin.rpc('save_draft_tenancy', {
          p_tenancy_id: null,
          p_landlord_id: user.id,
          p_scope: scope,
          p_property_id: scope === 'building' ? null : body.property_id,
          p_building_id: scope === 'building' || scope === 'flat_unit' ? body.building_id : null,
          p_start_date: body.start_date || null,
          p_end_date: body.end_date || null,
          p_rent_amount: rentAmount,
          p_rent_frequency: body.rent_frequency || 'monthly',
          p_deposit_amount: depositAmount,
          p_tenancy_type: body.tenancy_type || 'fixed',
          p_draft_occupants: draftOccupants,
          p_room_ids: roomIds,
        });
        if (draftError) {
          const status = draftError.code === '42501' ? 403 : 400;
          return json({ error: draftError.message || 'Could not save tenancy draft' }, status);
        }
        if (!draftResult?.tenancy?.id || draftResult.tenancy.status !== 'draft') {
          return json({ error: 'Draft tenancy save returned an invalid result' }, 500);
        }
        return json({ tenancy: draftResult.tenancy, occupants: [], invitations: [], warning: null }, 201);
      }

      const tenants = Array.isArray(body.tenants) && body.tenants.length
        ? body.tenants
        : (body.tenant_email ? [{ first_name: body.first_name || '', last_name: body.last_name || '', email: body.tenant_email, is_lead: true }] : []);
      if (tenants.length === 0) return json({ error: 'At least one tenant is required' }, 400);

      let normalizedTenants;
      try {
        normalizedTenants = normalizeTenantRoster(tenants);
      } catch (validationError) {
        return json({ error: validationError.message }, 400);
      }
      let activeConflicts = [];
      if (scope === 'building') {
        const { data: buildingTenancies, error: tenancyQueryError } = await admin
          .from('tenancies')
          .select('id, scope')
          .eq('building_id', body.building_id)
          .eq('status', 'active')
          .or('end_date.is.null,end_date.gte.' + new Date().toISOString().slice(0, 10));
        if (tenancyQueryError) return json({ error: tenancyQueryError.message }, 500);
        activeConflicts = buildingTenancies || [];
      } else {
        const { data: propertyTenancies, error: tenancyQueryError } = await admin
          .from('tenancies')
          .select('id, scope')
          .eq('property_id', body.property_id)
          .eq('status', 'active')
          .or('end_date.is.null,end_date.gte.' + new Date().toISOString().slice(0, 10));
        if (tenancyQueryError) return json({ error: tenancyQueryError.message }, 500);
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
        const { data: rooms, error: roomQueryError } = await admin.from('rooms').select('id, property_id, status').in('id', roomIds);
        if (roomQueryError) return json({ error: roomQueryError.message }, 500);
        if (!rooms || rooms.length !== roomIds.length) return json({ error: 'One or more rooms could not be found' }, 400);
        for (const room of rooms) {
          if (room.property_id !== body.property_id) return json({ error: 'Room and tenancy must belong to the same property' }, 400);
          if (room.status === 'unavailable') return json({ error: `Room ${room.id} is unavailable` }, 409);
          const { data: activeAssignments, error: assignmentQueryError } = await admin.from('tenancy_room_assignments').select('id').eq('room_id', room.id).is('ended_at', null).limit(1);
          if (assignmentQueryError) return json({ error: assignmentQueryError.message }, 500);
          if (activeAssignments?.length) return json({ error: 'Room is already assigned to an active tenancy' }, 409);
        }
      }

      const invitationPlans = normalizedTenants.map((tenant) => ({
        ...tenant,
        token: createInvitationToken(),
        expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      }));
      const { data: created, error: createError } = await admin.rpc('create_tenancy_with_invitations', {
        p_landlord_id: user.id,
        p_scope: scope,
        p_property_id: scope === 'building' ? null : body.property_id,
        p_building_id: scope === 'building' || scope === 'flat_unit' ? body.building_id : null,
        p_start_date: body.start_date || null,
        p_end_date: body.end_date || null,
        p_rent_amount: rentAmount,
        p_rent_frequency: body.rent_frequency || 'monthly',
        p_deposit_amount: depositAmount,
        p_tenancy_type: body.tenancy_type || 'fixed',
        p_tenants: invitationPlans.map((tenant) => ({
          first_name: tenant.first_name,
          last_name: tenant.last_name,
          email: tenant.email,
          is_lead: tenant.is_lead,
          token_hash: hashInvitationToken(tenant.token),
          expires_at: tenant.expires_at,
        })),
        p_room_ids: roomIds,
      });
      if (createError) {
        const status = createError.code === '42501'
          ? 403
          : createError.code === '23505' || /active tenancy|already assigned/i.test(createError.message || '')
            ? 409
            : 400;
        return json({ error: createError.message || 'Could not create tenancy and invitations' }, status);
      }
      if (!created?.tenancy || !Array.isArray(created.occupants) || !Array.isArray(created.invitations)) {
        return json({ error: 'Tenancy creation returned an incomplete result' }, 500);
      }

      const tenancy = created.tenancy;
      const occupants = created.occupants;
      const { invitations, warnings } = await deliverTenancyInvitations(
        admin,
        user,
        tenancy,
        created.invitations,
        invitationPlans
      );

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
      const occupantEmailCheck = await linkedOccupantEmailMatches(admin, occupant, invitation.email);
      if (occupantEmailCheck.error) return json({ error: occupantEmailCheck.error.message }, 500);
      if (!tenancy || tenancy.landlord_id !== user.id || !tenancyIsActive(tenancy)
        || !occupant || occupant.tenancy_id !== tenancy.id
        || !occupantEmailCheck.matches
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

    const tenancyActivationMatch = path.match(/^tenancies\/([^/]+)\/activate$/);
    if (tenancyActivationMatch && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can activate tenancies' }, 403);
      const activation = await activateDraftTenancy(admin, user, tenancyActivationMatch[1]);
      if (activation.error) return json({ error: activation.error }, activation.status);
      return json(activation.data);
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

      if (existing.status === 'draft' && body.status === 'active') {
        const activation = await activateDraftTenancy(admin, user, tenancyId);
        if (activation.error) return json({ error: activation.error }, activation.status);
        return json(activation.data);
      }

      if (existing.status === 'draft' && (body.status === undefined || body.status === 'draft')) {
        const scopeInput = body.scope === undefined ? existing.scope : String(body.scope);
        const scope = scopeInput === 'whole_property' ? 'standalone' : scopeInput;
        if (!['standalone', 'flat_unit', 'building', 'room'].includes(scope)) {
          return json({ error: 'Invalid tenancy scope' }, 400);
        }
        let draftOccupants;
        try {
          const draftTenants = body.tenants !== undefined
            ? body.tenants
            : (body.tenant_email !== undefined
              ? (body.tenant_email ? [{ first_name: body.first_name || '', last_name: body.last_name || '', email: body.tenant_email, is_lead: true }] : [])
              : existing.draft_occupants || []);
          draftOccupants = normalizeDraftTenantRoster(draftTenants);
        } catch (validationError) {
          return json({ error: validationError.message }, 400);
        }

        const propertyId = scope === 'building'
          ? null
          : (body.property_id === undefined ? existing.property_id : body.property_id);
        const buildingId = scope === 'building' || scope === 'flat_unit'
          ? (body.building_id === undefined ? existing.building_id : body.building_id)
          : null;
        const roomIds = scope === 'room'
          ? [...new Set((Array.isArray(body.room_ids) ? body.room_ids : (existing.draft_room_ids || [])).map((id) => String(id)).filter(Boolean))]
          : [];
        const rentAmount = body.rent_amount === undefined
          ? existing.rent_amount
          : (body.rent_amount == null || body.rent_amount === '' ? null : Number(body.rent_amount));
        const depositAmount = body.deposit_amount === undefined
          ? existing.deposit_amount
          : (body.deposit_amount == null || body.deposit_amount === '' ? null : Number(body.deposit_amount));
        if ((rentAmount !== null && (!Number.isFinite(rentAmount) || rentAmount < 0))
          || (depositAmount !== null && (!Number.isFinite(depositAmount) || depositAmount < 0))) {
          return json({ error: 'Rent and deposit amounts must be valid non-negative numbers' }, 400);
        }

        const { data: draftResult, error: draftError } = await admin.rpc('save_draft_tenancy', {
          p_tenancy_id: tenancyId,
          p_landlord_id: user.id,
          p_scope: scope,
          p_property_id: propertyId,
          p_building_id: buildingId,
          p_start_date: body.start_date === undefined ? existing.start_date : (body.start_date || null),
          p_end_date: body.end_date === undefined ? existing.end_date : (body.end_date || null),
          p_rent_amount: rentAmount,
          p_rent_frequency: body.rent_frequency === undefined ? existing.rent_frequency : (body.rent_frequency || 'monthly'),
          p_deposit_amount: depositAmount,
          p_tenancy_type: body.tenancy_type === undefined ? existing.tenancy_type : (body.tenancy_type || 'fixed'),
          p_draft_occupants: draftOccupants,
          p_room_ids: roomIds,
        });
        if (draftError) {
          const status = draftError.code === '42501' ? 403 : 400;
          return json({ error: draftError.message || 'Could not save tenancy draft' }, status);
        }
        return json({ tenancy: draftResult?.tenancy, occupants: [], invitations: [], warning: null });
      }

      if (existing.status !== 'draft' && body.status === 'draft') {
        return json({ error: 'An active or historical tenancy cannot be reverted to draft' }, 409);
      }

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
      const previousFrequency = existing.rent_frequency || 'monthly';
      const nextFrequency = body.rent_frequency === undefined ? previousFrequency : (body.rent_frequency || 'monthly');
      const frequencyChanged = String(previousFrequency).toLowerCase() !== String(nextFrequency).toLowerCase();
      if (body.rent_amount !== undefined) {
        updates.rent_amount = body.rent_amount;
      }
      if (body.rent_amount !== undefined || frequencyChanged) {
        const oldHistory = Array.isArray(existing.rent_change_history) ? existing.rent_change_history : [];
        const changedAt = new Date().toISOString();
        const rentChange = {
          changed_at: changedAt,
          changed_by: user.id,
        };
        if (body.rent_amount !== undefined) {
          rentChange.previous_amount = existing.rent_amount;
          rentChange.new_amount = body.rent_amount;
        }
        if (frequencyChanged) {
          rentChange.previous_frequency = previousFrequency;
          rentChange.new_frequency = nextFrequency;
          const effectiveDate = new Date(changedAt);
          effectiveDate.setUTCDate(effectiveDate.getUTCDate() + 1);
          rentChange.effective_date = effectiveDate.toISOString().slice(0, 10);
        }
        updates.rent_change_history = [...oldHistory, rentChange];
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
      let q = admin.from('applications').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ applications: [] });
        q = q.in('property_id', propertyIds);
      } else {
        q = q.eq('applicant_id', user.id);
      }
      const { data, error } = await q;
      if (error) return json({ error: error.message }, 500);
      const propertyIds = [...new Set((data || []).map((item) => item.property_id).filter(Boolean))];
      const tenancyIds = [...new Set((data || []).map((item) => item.tenancy_id).filter(Boolean))];
      const [{ data: properties }, { data: tenancies }] = await Promise.all([
        propertyIds.length
          ? admin.from('properties').select('id,address_line1,postcode').in('id', propertyIds)
          : Promise.resolve({ data: [] }),
        tenancyIds.length
          ? admin.from('tenancies').select('id,start_date,end_date').in('id', tenancyIds)
          : Promise.resolve({ data: [] }),
      ]);
      const propertyById = new Map((properties || []).map((item) => [item.id, item]));
      const tenancyById = new Map((tenancies || []).map((item) => [item.id, item]));
      return json({
        applications: (data || []).map((item) => ({
          ...item,
          properties: propertyById.get(item.property_id) || null,
          tenancies: item.tenancy_id ? tenancyById.get(item.tenancy_id) || null : null,
        })),
      });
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
      const body = await request.json();
      const propertyId = body.property_id || body.room_id || null;
      if (!propertyId) return json({ error: 'property_id or room_id is required' }, 400);
      const applicantEmail = normalizeEmail(body.applicant_email);
      if (!applicantEmail) return json({ error: 'applicant_email is required' }, 400);
      const { data: property, error: propertyError } = await admin
        .from('properties')
        .select('id,landlord_id')
        .eq('id', propertyId)
        .maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (!property) return json({ error: 'Property or room not found' }, 404);
      if (profile?.role === 'landlord' && property.landlord_id !== user.id) {
        return json({ error: 'Property not found or not authorized' }, 403);
      }
      if (profile?.role !== 'landlord' && profile?.role !== 'tenant') {
        return json({ error: 'Only landlords or tenants can create applications' }, 403);
      }
      const applicantId = profile.role === 'tenant'
        ? user.id
        : body.applicant_id || null;
      if (profile.role === 'tenant' && applicantEmail !== normalizeEmail(profile.email || user.email)) {
        return json({ error: 'Applicant email must match the authenticated account' }, 403);
      }
      const status = profile.role === 'landlord'
        ? (body.status === 'submitted' ? 'submitted' : 'draft')
        : (body.status === 'draft' ? 'draft' : 'submitted');
      const submittedDocuments = Array.isArray(body.submitted_documents) ? body.submitted_documents : [];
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
        property_id: propertyId,
        room_id: body.room_id || null,
        landlord_id: property.landlord_id,
        applicant_id: applicantId,
        applicant_email: applicantEmail,
        applicant_name: String(body.applicant_name || '').trim() || null,
        applicant_phone: String(body.applicant_phone || '').trim() || null,
        applicant_information: body.applicant_information && typeof body.applicant_information === 'object'
          ? body.applicant_information
          : {},
        rent_offer: body.rent_offer || null,
        move_in_date: body.move_in_date || null,
        message: body.message || null,
        status,
        document_requirements: requirements || [],
        submitted_documents: submittedDocuments,
      }).select().single();
      if (error) return json({ error: error.message }, 400);
      await admin.from('application_history').insert({
        application_id: data.id,
        actor_id: user.id,
        from_status: null,
        to_status: status,
        details: { source: 'api', submitted_documents: submittedDocuments.length },
      });
      if (status === 'submitted') {
        await createNotification(admin, {
          userId: property.landlord_id,
          type: 'application_submitted',
          message: `A tenant application was submitted for ${data.applicant_name || applicantEmail}.`,
          eventKey: `application_submitted:${data.id}`,
          data: { application_id: data.id, property_id: propertyId },
        });
      }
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
      const isLandlord = existing.landlord_id === user.id || property?.data?.landlord_id === user.id;
      const isApplicant = existing.applicant_id === user.id;
      if (!isLandlord && !isApplicant) return json({ error: 'Not authorized' }, 403);
      const changes = {};
      if (body.status && isLandlord) {
        if (!['submitted', 'under_review', 'additional_info_requested', 'approved', 'rejected', 'withdrawn'].includes(body.status)) {
          return json({ error: 'Invalid application status' }, 400);
        }
        if (body.status === 'rejected' && !String(body.rejection_reason || '').trim()) {
          return json({ error: 'A rejection reason is required' }, 400);
        }
        if (body.status === 'additional_info_requested' && !String(body.additional_information_requested || '').trim()) {
          return json({ error: 'A request for additional information is required' }, 400);
        }
        changes.status = body.status;
        changes.reviewed_by = user.id;
        changes.reviewed_at = new Date().toISOString();
        if (body.rejection_reason !== undefined) changes.rejection_reason = String(body.rejection_reason).trim();
        if (body.additional_information_requested !== undefined) {
          changes.additional_information_requested = String(body.additional_information_requested).trim();
        }
        if (body.status === 'approved') changes.approved_at = new Date().toISOString();
        if (body.status === 'rejected') changes.rejected_at = new Date().toISOString();
      }
      if (body.status === 'withdrawn' && isApplicant) {
        changes.status = 'withdrawn';
        changes.withdrawn_at = new Date().toISOString();
      }
      if (body.message && isApplicant) changes.message = String(body.message).trim();
      if (body.applicant_information && isApplicant) changes.applicant_information = body.applicant_information;
      if (body.respond_to_request && isApplicant && existing.status === 'additional_info_requested') {
        changes.status = 'submitted';
        changes.additional_information_requested = null;
      }
      const { data, error } = await admin.rpc('sprint9_update_application', {
        p_application_id: applicationId,
        p_actor_id: user.id,
        p_status: body.status || null,
        p_reason: body.rejection_reason || null,
        p_additional_request: body.additional_information_requested || null,
        p_applicant_information: body.applicant_information || null,
        p_message: body.message || null,
        p_respond_to_request: body.respond_to_request === true,
      });
      if (error) {
        const statusCode = /authoriz|only the/i.test(error.message) ? 403 : 400;
        return json({ error: error.message }, statusCode);
      }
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

    // ===== TENANCY NOTICES =====
    if (path === 'notices' && method === 'GET') {
      if (profile?.role === 'landlord') {
        const { data: tenancies, error: tenancyError } = await admin
          .from('tenancies')
          .select('id')
          .eq('landlord_id', user.id);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const tenancyIds = (tenancies || []).map((item) => item.id);
        if (!tenancyIds.length) return json({ notices: [] });
        const { data, error } = await admin
          .from('tenancy_notices')
          .select('*,tenancy_notice_recipients(*)')
          .in('tenancy_id', tenancyIds)
          .order('created_at', { ascending: false });
        if (error) return json({ error: error.message }, 500);
        const noticeIds = (data || []).map((item) => item.id);
        let acknowledgements = [];
        if (noticeIds.length) {
          const result = await admin
            .from('tenancy_notice_acknowledgements')
            .select('*')
            .in('notice_id', noticeIds);
          acknowledgements = result.data || [];
        }
        return json({
          notices: (data || []).map((notice) => ({
            ...notice,
            acknowledgements: acknowledgements.filter((item) => item.notice_id === notice.id),
          })),
        });
      }
      const { data: occupants, error: occupantError } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id')
        .eq('user_id', user.id);
      if (occupantError) return json({ error: occupantError.message }, 500);
      const tenancyIds = [...new Set((occupants || []).map((item) => item.tenancy_id))];
      if (!tenancyIds.length) return json({ notices: [] });
      const { data: recipientRows, error: recipientError } = await admin
        .from('tenancy_notice_recipients')
        .select('notice_id')
        .eq('recipient_id', user.id);
      if (recipientError) return json({ error: recipientError.message }, 500);
      const noticeIds = (recipientRows || []).map((item) => item.notice_id);
      if (!noticeIds.length) return json({ notices: [] });
      const { data, error } = await admin
        .from('tenancy_notices')
        .select('*,tenancy_notice_recipients(*)')
        .in('id', noticeIds)
        .eq('status', 'issued')
        .order('issued_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);
      const visible = (data || []).filter((notice) => tenancyIds.includes(notice.tenancy_id));
      const visibleIds = visible.map((item) => item.id);
      let acknowledgements = [];
      if (visibleIds.length) {
        const result = await admin
          .from('tenancy_notice_acknowledgements')
          .select('*')
          .in('notice_id', visibleIds)
          .eq('recipient_id', user.id);
        acknowledgements = result.data || [];
      }
      return json({
        notices: visible.map((notice) => ({
          ...notice,
          acknowledgements: acknowledgements.filter((item) => item.notice_id === notice.id),
        })),
      });
    }

    if (path === 'notices' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create notices' }, 403);
      const body = await request.json();
      const tenancyId = String(body.tenancy_id || '').trim();
      const title = String(body.title || '').trim();
      const message = String(body.message || '').trim();
      if (!tenancyId || !title || !message) return json({ error: 'tenancy_id, title and message are required' }, 400);
      const { data: tenancy, error: tenancyError } = await admin
        .from('tenancies')
        .select('id,landlord_id,property_id,status')
        .eq('id', tenancyId)
        .eq('landlord_id', user.id)
        .maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy) return json({ error: 'Tenancy not found or not authorized' }, 403);
      if (tenancy.status === 'draft') return json({ error: 'Draft tenancies cannot receive notices' }, 400);
      const category = String(body.category || 'General tenancy communication').trim();
      const issueNow = body.issue === true;
      const recipientIds = Array.isArray(body.recipient_ids) ? [...new Set(body.recipient_ids.map(String).filter(Boolean))] : [];
      if (issueNow && recipientIds.length === 0) {
        const { data: occupants } = await admin
          .from('tenancy_occupants')
          .select('id,user_id')
          .eq('tenancy_id', tenancyId)
          .not('user_id', 'is', null);
        recipientIds.push(...(occupants || []).map((item) => item.user_id));
      }
      const validRecipientIds = [];
      for (const recipientId of recipientIds) {
        const { data: occupant } = await admin
          .from('tenancy_occupants')
          .select('id,user_id')
          .eq('tenancy_id', tenancyId)
          .eq('user_id', recipientId)
          .maybeSingle();
        if (occupant) validRecipientIds.push(recipientId);
      }
      if (issueNow && validRecipientIds.length === 0) {
        return json({ error: 'At least one eligible occupant is required' }, 400);
      }
      const attachmentIds = Array.isArray(body.attachments)
        ? body.attachments.map((item) => typeof item === 'string' ? item : item?.document_id).filter(Boolean)
        : [];
      const attachments = [];
      for (const attachmentId of attachmentIds) {
        const { data: document, error: documentError } = await admin
          .from('documents')
          .select('id,name,original_filename,file_path')
          .eq('id', attachmentId)
          .maybeSingle();
        if (documentError) return json({ error: documentError.message }, 500);
        if (!document) return json({ error: 'Attachment not found or not authorized' }, 403);
        const { data: ownerOrShare } = await admin.rpc('user_can_access_document', { target_document_id: document.id });
        if (!ownerOrShare) return json({ error: 'Attachment not found or not authorized' }, 403);
        attachments.push({
          document_id: document.id,
          name: document.name,
          filename: document.original_filename,
          file_path: document.file_path,
        });
      }
      const { data: notice, error: noticeError } = await admin
        .from('tenancy_notices')
        .insert({
          tenancy_id: tenancyId,
          property_id: tenancy.property_id,
          landlord_id: user.id,
          category,
          title,
          message,
          attachments,
          status: issueNow ? 'issued' : 'draft',
          issued_at: issueNow ? new Date().toISOString() : null,
          replacement_of: body.replacement_of || null,
          created_by: user.id,
        })
        .select()
        .single();
      if (noticeError) return json({ error: noticeError.message }, 400);
      if (issueNow) {
        for (const recipientId of validRecipientIds) {
          const { data: occupant } = await admin
            .from('tenancy_occupants')
            .select('id')
            .eq('tenancy_id', tenancyId)
            .eq('user_id', recipientId)
            .maybeSingle();
          await admin.from('tenancy_notice_recipients').insert({
            notice_id: notice.id,
            recipient_id: recipientId,
            occupant_id: occupant?.id || null,
            delivery_status: 'delivered',
            delivered_at: new Date().toISOString(),
          });
          await createNotification(admin, {
            userId: recipientId,
            type: 'notice_issued',
            message: `Notice issued: ${title}`,
            eventKey: `notice_issued:${notice.id}:${recipientId}`,
            data: { notice_id: notice.id, tenancy_id: tenancyId },
          });
        }
      }
      return json({ notice }, issueNow ? 201 : 200);
    }

    const noticeMatch = path.match(/^notices\/([^/]+)$/);
    if (noticeMatch && method === 'PATCH') {
      const noticeId = noticeMatch[1];
      const body = await request.json();
      const { data: notice, error: noticeError } = await admin
        .from('tenancy_notices')
        .select('*')
        .eq('id', noticeId)
        .maybeSingle();
      if (noticeError) return json({ error: noticeError.message }, 500);
      if (!notice) return json({ error: 'Notice not found' }, 404);
      if (notice.landlord_id !== user.id) return json({ error: 'Notice not found or not authorized' }, 403);
      if (body.action === 'withdraw') {
        if (notice.status !== 'issued') return json({ error: 'Only issued notices can be withdrawn' }, 400);
        const reason = String(body.reason || '').trim();
        const { data, error } = await admin
          .from('tenancy_notices')
          .update({ status: 'withdrawn', withdrawn_at: new Date().toISOString(), withdrawal_reason: reason || null, updated_at: new Date().toISOString() })
          .eq('id', noticeId)
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        return json({ notice: data });
      }
      if (notice.status !== 'draft') return json({ error: 'Issued notice content is immutable; create a replacement notice' }, 409);
      const updates = {};
      if (body.category !== undefined) updates.category = String(body.category).trim();
      if (body.title !== undefined) updates.title = String(body.title).trim();
      if (body.message !== undefined) updates.message = String(body.message).trim();
      if (body.attachments !== undefined) updates.attachments = Array.isArray(body.attachments) ? body.attachments : [];
      if (body.issue === true) {
        const tenantIds = Array.isArray(body.recipient_ids) ? [...new Set(body.recipient_ids.map(String).filter(Boolean))] : [];
        if (!tenantIds.length) {
          const { data: occupants } = await admin
            .from('tenancy_occupants')
            .select('user_id')
            .eq('tenancy_id', notice.tenancy_id)
            .not('user_id', 'is', null);
          tenantIds.push(...(occupants || []).map((item) => item.user_id));
        }
        const eligible = [];
        for (const tenantId of tenantIds) {
          const { data: occupant } = await admin
            .from('tenancy_occupants')
            .select('id')
            .eq('tenancy_id', notice.tenancy_id)
            .eq('user_id', tenantId)
            .maybeSingle();
          if (occupant) eligible.push({ tenantId, occupantId: occupant.id });
        }
        if (!eligible.length) return json({ error: 'At least one eligible occupant is required' }, 400);
        updates.status = 'issued';
        updates.issued_at = new Date().toISOString();
        const { data, error } = await admin
          .from('tenancy_notices')
          .update({ ...updates, updated_at: new Date().toISOString() })
          .eq('id', noticeId)
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        for (const recipient of eligible) {
          await admin.from('tenancy_notice_recipients').insert({
            notice_id: noticeId,
            recipient_id: recipient.tenantId,
            occupant_id: recipient.occupantId,
            delivery_status: 'delivered',
            delivered_at: new Date().toISOString(),
          });
          await createNotification(admin, {
            userId: recipient.tenantId,
            type: 'notice_issued',
            message: `Notice issued: ${data.title}`,
            eventKey: `notice_issued:${noticeId}:${recipient.tenantId}`,
            data: { notice_id: noticeId, tenancy_id: notice.tenancy_id },
          });
        }
        return json({ notice: data });
      }
      if (Object.keys(updates).length) {
        const { data, error } = await admin
          .from('tenancy_notices')
          .update({ ...updates, updated_at: new Date().toISOString() })
          .eq('id', noticeId)
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        return json({ notice: data });
      }
      return json({ notice });
    }

    if (path === 'notices/acknowledge' && method === 'POST') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can acknowledge notices' }, 403);
      const body = await request.json();
      const noticeId = String(body.notice_id || '').trim();
      if (!noticeId) return json({ error: 'notice_id is required' }, 400);
      const { data: recipient } = await admin
        .from('tenancy_notice_recipients')
        .select('notice_id,recipient_id')
        .eq('notice_id', noticeId)
        .eq('recipient_id', user.id)
        .maybeSingle();
      if (!recipient) return json({ error: 'Notice not found or not authorized' }, 403);
      const { data: existing } = await admin
        .from('tenancy_notice_acknowledgements')
        .select('id')
        .eq('notice_id', noticeId)
        .eq('recipient_id', user.id)
        .maybeSingle();
      let acknowledgement = existing;
      if (!acknowledgement) {
        const { data, error } = await admin
          .from('tenancy_notice_acknowledgements')
          .insert({ notice_id: noticeId, recipient_id: user.id })
          .select()
          .single();
        if (error) return json({ error: error.message }, 400);
        acknowledgement = data;
        const { data: notice } = await admin
          .from('tenancy_notices')
          .select('landlord_id,title,tenancy_id')
          .eq('id', noticeId)
          .maybeSingle();
        if (notice) {
          await createNotification(admin, {
            userId: notice.landlord_id,
            type: 'notice_acknowledged',
            message: `A tenant acknowledged the notice: ${notice.title}`,
            eventKey: `notice_acknowledged:${noticeId}:${user.id}`,
            data: { notice_id: noticeId, tenancy_id: notice.tenancy_id, tenant_id: user.id },
          });
        }
      }
      return json({ acknowledgement });
    }

    // ===== MESSAGES =====
    if (path === 'messages/conversations' && method === 'GET') {
      if (!['landlord', 'tenant'].includes(profile?.role)) return json({ error: 'Messaging access required' }, 403);
      let linkedTenancyIds = [];
      if (profile.role === 'landlord') {
        const { data: landlordTenancies, error } = await admin.from('tenancies')
          .select('*').eq('landlord_id', user.id);
        if (error) return json({ error: error.message }, 500);
        linkedTenancyIds = (landlordTenancies || []).map((tenancy) => tenancy.id);
      } else {
        const [{ data: occupantRows, error: occupantError }, { data: primaryRows, error: primaryError }] = await Promise.all([
          admin.from('tenancy_occupants').select('tenancy_id').eq('user_id', user.id),
          admin.from('tenancies').select('id').eq('tenant_id', user.id),
        ]);
        if (occupantError || primaryError) return json({ error: occupantError?.message || primaryError?.message }, 500);
        linkedTenancyIds = [...new Set([
          ...(occupantRows || []).map((row) => row.tenancy_id),
          ...(primaryRows || []).map((row) => row.id),
        ].filter(Boolean))];
      }
      if (!linkedTenancyIds.length) return json({ conversations: [], unread_count: 0 });

      const { data: tenancies, error: tenancyError } = await admin.from('tenancies')
        .select('id,property_id,building_id,landlord_id,tenant_id,status,end_date,start_date,scope,created_at')
        .in('id', linkedTenancyIds);
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      const eligibleTenancies = (tenancies || []).filter((tenancy) => tenancy.status !== 'draft');
      const tenancyIds = eligibleTenancies.map((tenancy) => tenancy.id);
      if (!tenancyIds.length) return json({ conversations: [], unread_count: 0 });

      const propertyIds = [...new Set(eligibleTenancies.map((tenancy) => tenancy.property_id).filter(Boolean))];
      const buildingIds = [...new Set(eligibleTenancies.map((tenancy) => tenancy.building_id).filter(Boolean))];
      const landlordIds = [...new Set(eligibleTenancies.map((tenancy) => tenancy.landlord_id).filter(Boolean))];
      const [
        { data: occupants, error: occupantsError },
        { data: properties, error: propertiesError },
        { data: buildings, error: buildingsError },
        { data: landlords, error: landlordsError },
        { data: messages, error: messagesError },
        { data: assignments, error: assignmentsError },
      ] = await Promise.all([
        admin.from('tenancy_occupants').select('tenancy_id,user_id,first_name,last_name,email,is_lead').in('tenancy_id', tenancyIds),
        propertyIds.length ? admin.from('properties').select('id,name,unit_name,address_line1,building_id,landlord_id').in('id', propertyIds) : Promise.resolve({ data: [], error: null }),
        buildingIds.length ? admin.from('buildings').select('id,name,address_line1,landlord_id').in('id', buildingIds) : Promise.resolve({ data: [], error: null }),
        landlordIds.length ? admin.from('profiles').select('id,name,email').in('id', landlordIds) : Promise.resolve({ data: [], error: null }),
        admin.from('messages').select('id,tenancy_id,sender_id,recipient_id,content,created_at,read_at')
          .in('tenancy_id', tenancyIds).order('created_at', { ascending: false }).limit(2000),
        admin.from('tenancy_room_assignments').select('tenancy_id,ended_at,rooms(name,room_type,property_id)').in('tenancy_id', tenancyIds),
      ]);
      const lookupError = occupantsError || propertiesError || buildingsError || landlordsError || messagesError || assignmentsError;
      if (lookupError) return json({ error: lookupError.message }, 500);

      const occupantIds = [...new Set([
        ...(occupants || []).map((occupant) => occupant.user_id),
        ...eligibleTenancies.map((tenancy) => tenancy.tenant_id),
      ].filter(Boolean))];
      const { data: tenantProfiles, error: tenantProfilesError } = occupantIds.length
        ? await admin.from('profiles').select('id,name,email').in('id', occupantIds)
        : { data: [], error: null };
      if (tenantProfilesError) return json({ error: tenantProfilesError.message }, 500);
      const occupantById = new Map((occupants || []).map((occupant) => [occupant.user_id, occupant]));
      const profileById = new Map([...(landlords || []), ...(tenantProfiles || [])].map((item) => [item.id, item]));
      const propertyById = new Map((properties || []).map((item) => [item.id, item]));
      const buildingById = new Map((buildings || []).map((item) => [item.id, item]));
      const conversations = [];
      for (const tenancy of eligibleTenancies) {
        const eligibleTenantIds = [...new Set([
          tenancy.tenant_id,
          ...(occupants || []).filter((occupant) => occupant.tenancy_id === tenancy.id).map((occupant) => occupant.user_id),
        ].filter(Boolean))];
        const tenantParticipantIds = profile?.role === 'landlord'
          ? eligibleTenantIds
          : eligibleTenantIds.includes(user.id) ? [user.id] : [];
        for (const tenantId of tenantParticipantIds) {
          const participant = profileById.get(tenantId);
          const landlord = profileById.get(tenancy.landlord_id);
          if (!participant || !landlord) continue;
          const threadMessages = (messages || []).filter((message) => message.tenancy_id === tenancy.id
            && ((message.sender_id === tenancy.landlord_id && message.recipient_id === tenantId)
              || (message.sender_id === tenantId && message.recipient_id === tenancy.landlord_id)));
          const latest = threadMessages[0] || null;
          const property = propertyById.get(tenancy.property_id);
          const building = buildingById.get(tenancy.building_id);
          const roomCandidate = (assignments || []).find((assignment) => assignment.tenancy_id === tenancy.id && !assignment.ended_at)?.rooms;
          const room = tenancy.property_id && roomCandidate?.property_id === tenancy.property_id ? roomCandidate : null;
          const propertyLabel = property?.unit_name || property?.name || property?.address_line1
            || building?.name || building?.address_line1 || 'Tenancy';
          const counterpart = profile?.role === 'landlord' ? participant : landlord;
          const counterpartOccupant = profile?.role === 'landlord' ? occupantById.get(tenantId) : null;
          conversations.push({
            conversation_key: `${tenancy.id}:${tenantId}`,
            tenancy_id: tenancy.id,
            tenancy_status: tenancy.status,
            property_id: tenancy.property_id,
            building_id: tenancy.building_id,
            property_label: room?.name ? `${propertyLabel} · ${room.name}` : propertyLabel,
            counterpart: { id: counterpart.id, name: counterpart.name || counterpartOccupant?.email || counterpart.email || 'User' },
            participant_id: tenantId,
            latest_message: latest ? {
              id: latest.id,
              content: latest.content,
              created_at: latest.created_at,
              sender_id: latest.sender_id,
            } : null,
            unread_count: threadMessages.filter((message) => message.recipient_id === user.id && !message.read_at).length,
          });
        }
      }
      conversations.sort((left, right) => (
        new Date(right.latest_message?.created_at || 0) - new Date(left.latest_message?.created_at || 0)
      ));
      return json({
        conversations,
        unread_count: conversations.reduce((sum, conversation) => sum + conversation.unread_count, 0),
      });
    }

    if (path === 'messages' && method === 'GET') {
      const url = new URL(request.url);
      const tenancyId = url.searchParams.get('tenancy_id');
      if (!tenancyId) return json({ error: 'tenancy_id required' }, 400);
      if (!['landlord', 'tenant'].includes(profile?.role)) return json({ error: 'Messaging access required' }, 403);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
        .select('id,landlord_id,tenant_id,status').eq('id', tenancyId).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy || tenancy.status === 'draft') return json({ error: 'Not authorized for this tenancy' }, 403);

      let tenantParticipantId;
      if (profile.role === 'landlord') {
        if (tenancy.landlord_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
        const { data: occupants, error } = await admin.from('tenancy_occupants')
          .select('user_id').eq('tenancy_id', tenancyId).not('user_id', 'is', null);
        if (error) return json({ error: error.message }, 500);
        const participantIds = [...new Set([tenancy.tenant_id, ...(occupants || []).map((item) => item.user_id)].filter(Boolean))];
        const requestedParticipant = url.searchParams.get('participant_id');
        if (requestedParticipant) {
          if (!participantIds.includes(requestedParticipant)) return json({ error: 'Tenant is not associated with this tenancy' }, 403);
          tenantParticipantId = requestedParticipant;
        } else if (participantIds.length === 1) {
          tenantParticipantId = participantIds[0];
        } else {
          return json({ error: 'participant_id is required for this multi-occupant tenancy' }, 400);
        }
      } else {
        const { data: occupant, error } = await admin.from('tenancy_occupants')
          .select('id').eq('tenancy_id', tenancyId).eq('user_id', user.id).maybeSingle();
        if (error) return json({ error: error.message }, 500);
        if (!occupant && tenancy.tenant_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
        const requestedParticipant = url.searchParams.get('participant_id');
        if (requestedParticipant && requestedParticipant !== user.id) return json({ error: 'Invalid conversation participant' }, 403);
        tenantParticipantId = user.id;
      }
      const otherParticipantId = profile.role === 'landlord' ? tenantParticipantId : tenancy.landlord_id;
      const participantFilter = `and(sender_id.eq.${user.id},recipient_id.eq.${otherParticipantId}),and(sender_id.eq.${otherParticipantId},recipient_id.eq.${user.id})`;
      const { data, error } = await admin.from('messages')
        .select('*, sender:sender_id(id,name,email), recipient:recipient_id(id,name,email)')
        .eq('tenancy_id', tenancyId)
        .or(participantFilter)
        .order('created_at', { ascending: true });
      if (error) return json({ error: error.message }, 500);
      const now = new Date().toISOString();
      const { data: readRows, error: readError } = await admin.from('messages')
        .update({ read_at: now, updated_at: now })
        .eq('tenancy_id', tenancyId)
        .eq('sender_id', otherParticipantId)
        .eq('recipient_id', user.id)
        .is('read_at', null)
        .select('id,read_at');
      if (readError) return json({ error: readError.message }, 500);
      const readAtById = new Map((readRows || []).map((item) => [item.id, item.read_at]));
      return json({
        messages: (data || []).map((message) => ({
          ...message,
          read_at: readAtById.get(message.id) || message.read_at,
          sender_name: message.sender?.name || message.sender?.email || null,
          recipient_name: message.recipient?.name || message.recipient?.email || null,
        })),
      });
    }

    const messageMatch = path.match(/^messages\/([^/]+)$/);
    if (messageMatch && method === 'PATCH') {
      const messageId = messageMatch[1];
      const body = await request.json();
      if (body.read !== true && body.read !== false) return json({ error: 'read must be a boolean' }, 400);
      const { data: existing, error: existingError } = await admin.from('messages')
        .select('id,recipient_id,sender_id,tenancy_id').eq('id', messageId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing || existing.recipient_id !== user.id) return json({ error: 'Not authorized to update this message' }, 403);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
        .select('id,landlord_id,tenant_id,status').eq('id', existing.tenancy_id).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy || tenancy.status === 'draft') return json({ error: 'Not authorized to update this message' }, 403);
      let linkedTenant = tenancy.tenant_id === user.id;
      if (profile?.role === 'tenant' && !linkedTenant) {
        const { data: occupant, error: occupantError } = await admin.from('tenancy_occupants')
          .select('id').eq('tenancy_id', tenancy.id).eq('user_id', user.id).maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        linkedTenant = Boolean(occupant);
      }
      const { data: senderOccupant, error: senderOccupantError } = await admin.from('tenancy_occupants')
        .select('id').eq('tenancy_id', tenancy.id).eq('user_id', existing.sender_id).maybeSingle();
      if (senderOccupantError) return json({ error: senderOccupantError.message }, 500);
      const authorizedRecipient = profile?.role === 'landlord'
        ? tenancy.landlord_id === user.id
        : profile?.role === 'tenant' && linkedTenant;
      const authorizedSender = profile?.role === 'landlord'
        ? (tenancy.tenant_id === existing.sender_id || Boolean(senderOccupant))
        : existing.sender_id === tenancy.landlord_id;
      if (!authorizedRecipient || !authorizedSender) return json({ error: 'Not authorized to update this message' }, 403);
      const now = new Date().toISOString();
      const { data, error } = await admin.from('messages').update({
        read_at: body.read ? now : null,
        updated_at: now,
      }).eq('id', messageId).eq('recipient_id', user.id).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ message: data });
    }

    if (path === 'messages' && method === 'POST') {
      const body = await request.json();
      const tenancyId = body.tenancy_id;
      const content = typeof body.content === 'string' ? body.content.trim() : '';
      if (!tenancyId || !content) return json({ error: 'tenancy_id and content required' }, 400);
      if (content.length > 5000) return json({ error: 'Message must be 5000 characters or fewer' }, 400);
      if (Array.isArray(body.attachment_urls) && body.attachment_urls.length) {
        return json({ error: 'Message attachments are not supported' }, 400);
      }
      if (!['landlord', 'tenant'].includes(profile?.role)) return json({ error: 'Messaging access required' }, 403);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
        .select('id,property_id,landlord_id,tenant_id,status').eq('id', tenancyId).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy || tenancy.status === 'draft') return json({ error: 'Not authorized for this tenancy' }, 403);

      let tenantParticipantId;
      let recipientId;
      if (profile.role === 'landlord') {
        if (tenancy.landlord_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
        const { data: occupants, error } = await admin.from('tenancy_occupants')
          .select('user_id').eq('tenancy_id', tenancyId).not('user_id', 'is', null);
        if (error) return json({ error: error.message }, 500);
        const participantIds = [...new Set([tenancy.tenant_id, ...(occupants || []).map((item) => item.user_id)].filter(Boolean))];
        const requestedRecipient = body.recipient_id;
        if (requestedRecipient) {
          if (!participantIds.includes(requestedRecipient)) return json({ error: 'Recipient is not associated with this tenancy' }, 403);
          tenantParticipantId = requestedRecipient;
        } else if (participantIds.length === 1) {
          tenantParticipantId = participantIds[0];
        } else {
          return json({ error: 'recipient_id is required for this multi-occupant tenancy' }, 400);
        }
        recipientId = tenantParticipantId;
      } else {
        const { data: occupant, error } = await admin.from('tenancy_occupants')
          .select('id').eq('tenancy_id', tenancyId).eq('user_id', user.id).maybeSingle();
        if (error) return json({ error: error.message }, 500);
        if (!occupant && tenancy.tenant_id !== user.id) return json({ error: 'Not authorized for this tenancy' }, 403);
        if (body.recipient_id && body.recipient_id !== tenancy.landlord_id) return json({ error: 'Recipient is not associated with this tenancy' }, 403);
        tenantParticipantId = user.id;
        recipientId = tenancy.landlord_id;
      }
      const { data, error } = await admin.from('messages').insert({
        property_id: tenancy.property_id,
        tenancy_id: tenancy.id,
        sender_id: user.id,
        recipient_id: recipientId,
        content,
        conversation_key: `${tenancy.id}:${tenantParticipantId}`,
        attachment_urls: [],
      }).select('*, sender:sender_id(id,name,email), recipient:recipient_id(id,name,email)').single();
      if (error) return json({ error: error.message }, 400);
      await createNotification(admin, {
        userId: recipientId,
        type: 'message_received',
        message: `${profile?.name || user.email} sent you a message.`,
        eventKey: `message_received:${data.id}`,
        data: { message_id: data.id, tenancy_id: tenancy.id, sender_id: user.id, section: 'chat' },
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
        const { data: ownedTenancies, error: tenancyError } = await admin.from('tenancies')
          .select('id').eq('landlord_id', user.id);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const ownedTenancyIds = (ownedTenancies || []).map((tenancy) => tenancy.id);
        if (!ownedTenancyIds.length) return json({ payments: [] });
        query = query.eq('landlord_id', user.id).in('tenancy_id', ownedTenancyIds);
      } else {
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const { data: primaryTenancies, error: primaryTenancyError } = await admin
          .from('tenancies')
          .select('id')
          .eq('tenant_id', user.id);
        if (primaryTenancyError) return json({ error: primaryTenancyError.message }, 500);
        const tenancyIds = [...new Set([
          ...(occupancy || []).map((item) => item.tenancy_id),
          ...(primaryTenancies || []).map((item) => item.id),
        ].filter(Boolean))];
        if (!tenancyIds.length) {
          return requestedTenancyId
            ? json({ error: 'Tenancy not found or not linked to this account' }, 404)
            : json({ payments: [] });
        }
        if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        query = query.in('tenancy_id', requestedTenancyId ? [requestedTenancyId] : tenancyIds);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const paymentRows = data || [];
      const tenancyIds = [...new Set(paymentRows.map((payment) => payment.tenancy_id).filter(Boolean))];
      const { data: relatedTenancies, error: relatedTenancyError } = tenancyIds.length
        ? await admin.from('tenancies').select('id,landlord_id').in('id', tenancyIds)
        : { data: [], error: null };
      if (relatedTenancyError) return json({ error: relatedTenancyError.message }, 500);
      const landlordByTenancy = new Map((relatedTenancies || []).map((tenancy) => [tenancy.id, tenancy.landlord_id]));
      const scopedPaymentRows = paymentRows.filter((payment) => (
        payment.tenancy_id && landlordByTenancy.get(payment.tenancy_id) === payment.landlord_id
      ));
      const payments = await Promise.all(scopedPaymentRows.map(async (payment) => {
        const canViewEvidence = profile?.role === 'landlord' || payment.payer_id === user.id;
        const { proof_path, ...safePayment } = payment;
        if (profile?.role === 'tenant' && payment.payer_id !== user.id) {
          safePayment.payer_id = null;
          safePayment.reference = null;
          safePayment.proof_text = null;
          safePayment.rejection_reason = null;
        }
        return {
          ...safePayment,
          proof_file_url: canViewEvidence && proof_path
            ? await createAuthorizedStorageUrl(admin, 'payment-evidence', proof_path, 180, proof_path.split('/')[0])
            : null,
        };
      }));
      return json({ payments });
    }

    if (path === 'payments' && method === 'POST') {
      if (profile?.role !== 'tenant') return json({ error: 'Only tenants can submit payment evidence' }, 403);
      const body = await request.json();
      const { tenancy_id, landlord_id, amount, payment_date, reference, proof_text, proof_path, rent_period, idempotency_key, supersedes_payment_id } = body;
      if (!tenancy_id || !amount || !rent_period) return json({ error: 'tenancy_id, amount, and rent_period are required' }, 400);
      const numericAmount = Number(amount);
      if (!Number.isFinite(numericAmount) || numericAmount <= 0 || Math.round(numericAmount * 100) !== numericAmount * 100) {
        return json({ error: 'Payment amount must be a positive amount with no more than two decimal places' }, 400);
      }
      const normalizedRentPeriod = normalizeRentPeriod(rent_period);
      if (!normalizedRentPeriod) return json({ error: 'Rent period must be a valid date or month' }, 400);
      const { data: linkedTenancy, error: linkedTenancyError } = await admin
        .from('tenancies')
        .select('id, landlord_id, tenant_id, status, end_date, start_date, rent_frequency')
        .eq('id', tenancy_id)
        .maybeSingle();
      if (linkedTenancyError) return json({ error: linkedTenancyError.message }, 500);
      if (!linkedTenancy) return json({ error: 'Tenancy not found' }, 404);
      if (!tenancyIsActive(linkedTenancy)) return json({ error: 'Payments cannot be submitted for an inactive tenancy' }, 403);
      const { data: occupied, error: occupiedError } = await admin.from('tenancy_occupants')
        .select('id').eq('tenancy_id', tenancy_id).eq('user_id', user.id).maybeSingle();
      if (occupiedError) return json({ error: occupiedError.message }, 500);
      if (linkedTenancy.tenant_id !== user.id && !occupied) return json({ error: 'Not authorized for this tenancy' }, 403);
      if (landlord_id && landlord_id !== linkedTenancy.landlord_id) return json({ error: 'Invalid landlord for this tenancy' }, 400);
      if (!isRentPeriodForTenancy(linkedTenancy, normalizedRentPeriod)) {
        return json({ error: 'Rent period does not match the tenancy rent schedule' }, 400);
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotency_key || '')) {
        return json({ error: 'Invalid idempotency key' }, 400);
      }
      let validatedProofPath = null;
      if (proof_path) {
        try {
          validatedProofPath = await inspectPaymentEvidenceStorageObject(admin, user.id, proof_path);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      const { data: duplicate, error: duplicateError } = await admin
        .from('payments')
        .select('*')
        .eq('payer_id', user.id)
        .eq('idempotency_key', idempotency_key)
        .maybeSingle();
      if (duplicateError) return json({ error: duplicateError.message }, 500);
      if (duplicate) {
        if (duplicate.tenancy_id !== tenancy_id
          || Number(duplicate.amount) !== numericAmount
          || duplicate.rent_period !== normalizedRentPeriod
          || duplicate.supersedes_payment_id !== (supersedes_payment_id || null)) {
          return json({ error: 'Idempotency key was already used for a different payment submission' }, 409);
        }
        const { proof_path: duplicateProofPath, ...safeDuplicate } = duplicate;
        await createNotification(admin, {
          userId: linkedTenancy.landlord_id,
          type: 'payment_evidence_submitted',
          message: 'A tenant submitted rent payment evidence for review.',
          eventKey: `payment_evidence_submitted:${duplicate.id}`,
          data: { payment_id: duplicate.id, tenancy_id },
        });
        return json({
          payment: {
            ...safeDuplicate,
            proof_file_url: duplicateProofPath
              ? await createAuthorizedStorageUrl(admin, 'payment-evidence', duplicateProofPath, 180, user.id)
              : null,
          },
          duplicate: true,
        });
      }
      let priorEvidence = null;
      if (supersedes_payment_id) {
        const { data: prior, error: priorError } = await admin.from('payments')
          .select('id,tenancy_id,payer_id,status,rent_period,amount,evidence_version')
          .eq('id', supersedes_payment_id)
          .maybeSingle();
        if (priorError) return json({ error: priorError.message }, 500);
        if (!prior || prior.tenancy_id !== tenancy_id || prior.payer_id !== user.id || prior.status !== 'rejected') {
          return json({ error: 'Only your rejected evidence for this tenancy can be resubmitted' }, 403);
        }
        if (prior.rent_period !== normalizedRentPeriod || Number(prior.amount) !== numericAmount) {
          return json({ error: 'A resubmitted payment must keep the original rent period and amount' }, 400);
        }
        priorEvidence = prior;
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
        supersedes_payment_id: priorEvidence?.id || null,
        evidence_version: priorEvidence ? Number(priorEvidence.evidence_version || 1) + 1 : 1,
        status: 'pending',
      }).select().single();
      if (error?.code === '23505') {
        const { data: retryDuplicate, error: retryError } = await admin.from('payments')
          .select('*').eq('payer_id', user.id).eq('idempotency_key', idempotency_key).maybeSingle();
        if (retryError) return json({ error: retryError.message }, 500);
        if (retryDuplicate) {
          if (retryDuplicate.tenancy_id !== tenancy_id
            || Number(retryDuplicate.amount) !== numericAmount
            || retryDuplicate.rent_period !== normalizedRentPeriod
            || retryDuplicate.supersedes_payment_id !== (supersedes_payment_id || null)) {
            return json({ error: 'Idempotency key was already used for a different payment submission' }, 409);
          }
          const { proof_path: duplicateProofPath, ...safeDuplicate } = retryDuplicate;
          await createNotification(admin, {
            userId: linkedTenancy.landlord_id,
            type: 'payment_evidence_submitted',
            message: 'A tenant submitted rent payment evidence for review.',
            eventKey: `payment_evidence_submitted:${retryDuplicate.id}`,
            data: { payment_id: retryDuplicate.id, tenancy_id },
          });
          return json({
            payment: {
              ...safeDuplicate,
              proof_file_url: duplicateProofPath
                ? await createAuthorizedStorageUrl(admin, 'payment-evidence', duplicateProofPath, 180, user.id)
                : null,
            },
            duplicate: true,
          });
        }
        return json({ error: 'A resubmission already exists for this rejected evidence' }, 409);
      }
      if (error) return json({ error: error.message }, 400);
      const { proof_path: savedProofPath, ...safePayment } = data;
      await createNotification(admin, {
        userId: linkedTenancy.landlord_id,
        type: 'payment_evidence_submitted',
        message: 'A tenant submitted rent payment evidence for review.',
        eventKey: `payment_evidence_submitted:${data.id}`,
        data: { payment_id: data.id, tenancy_id },
      });
      return json({
        payment: {
          ...safePayment,
          proof_file_url: savedProofPath
            ? await createAuthorizedStorageUrl(admin, 'payment-evidence', savedProofPath, 180, user.id)
            : null,
        },
        extracted,
      }, 201);
    }

    const paymentMatch = path.match(/^payments\/([^/]+)$/);
    if (paymentMatch && method === 'PATCH') {
      const paymentId = paymentMatch[1];
      const body = await request.json();
      const { data: payment, error: paymentError } = await admin.from('payments').select('*').eq('id', paymentId).maybeSingle();
      if (paymentError) return json({ error: paymentError.message }, 500);
      if (!payment) return json({ error: 'Payment not found' }, 404);
      if (payment.landlord_id !== user.id && payment.payer_id !== user.id) return json({ error: 'Not authorized' }, 403);
      if (profile?.role === 'tenant') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date,tenant_id')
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
        if (tenancy.tenant_id !== user.id && !occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
      }
      if (profile?.role === 'landlord') {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id, landlord_id')
          .eq('id', payment.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy || tenancy.landlord_id !== user.id) {
          return json({ error: 'Tenancy not found or not authorized' }, 403);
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
      const alreadyApproved = body.status === 'approved' && payment.status === 'approved';
      let updated = payment;
      if (body.status && payment.status !== 'pending' && !alreadyApproved) {
        return json({ error: 'Only pending payments can be reviewed or cancelled' }, 409);
      }
      if ((body.status === 'approved' || body.status === 'rejected') && !alreadyApproved) {
        const { data: reviewed, error: reviewError } = await admin.rpc('review_rent_payment', {
          p_payment_id: paymentId,
          p_actor_id: user.id,
          p_status: body.status,
          p_rejection_reason: body.status === 'rejected' ? String(body.rejection_reason).trim() : null,
        });
        if (reviewError) {
          const statusCode = reviewError.code === '42501' ? 403 : reviewError.code === '40001' ? 409 : 400;
          return json({ error: reviewError.message }, statusCode);
        }
        updated = reviewed;
      } else if (body.status === 'cancelled') {
        if (payment.payer_id !== user.id) return json({ error: 'Only the payer can cancel a payment' }, 403);
        const { data: cancelled, error: cancelError } = await admin.from('payments')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .eq('id', paymentId)
          .eq('payer_id', user.id)
          .eq('status', 'pending')
          .select()
          .maybeSingle();
        if (cancelError) return json({ error: cancelError.message }, 400);
        if (!cancelled) return json({ error: 'Payment status changed. Refresh and try again.' }, 409);
        updated = cancelled;
      }
      if (payment.payer_id && !alreadyApproved) {
        await createNotification(admin, {
          userId: payment.payer_id,
          type: 'payment_status_updated',
          message: updated.status === 'rejected'
            ? "Rent payment evidence was rejected. See the payment record for the landlord's reason."
            : `Rent payment evidence was ${updated.status}.`,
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
      const { proof_path: updatedProofPath, ...safeUpdated } = updated;
      return json({
        payment: {
          ...safeUpdated,
          proof_file_url: updatedProofPath
            ? await createAuthorizedStorageUrl(admin, 'payment-evidence', updatedProofPath, 180, updatedProofPath.split('/')[0])
            : null,
        },
        ...(alreadyApproved ? { duplicate: true } : {}),
      });
    }

    // ===== RECEIPTS =====
    if (path === 'receipts' && method === 'GET') {
      let query = admin.from('receipts').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const { data: ownedTenancies, error: tenancyError } = await admin.from('tenancies')
          .select('id').eq('landlord_id', user.id);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const ownedTenancyIds = (ownedTenancies || []).map((tenancy) => tenancy.id);
        if (!ownedTenancyIds.length) return json({ receipts: [] });
        query = query.eq('issuer_id', user.id).in('tenancy_id', ownedTenancyIds);
      }
      else {
        query = query.eq('recipient_id', user.id);
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        if (requestedTenancyId) {
          const { data: occupancy, error: occupancyError } = await admin
            .from('tenancy_occupants')
            .select('tenancy_id')
            .eq('user_id', user.id);
          if (occupancyError) return json({ error: occupancyError.message }, 500);
          const { data: primary, error: primaryError } = await admin.from('tenancies')
            .select('id').eq('tenant_id', user.id);
          if (primaryError) return json({ error: primaryError.message }, 500);
          const tenancyIds = new Set([
            ...(occupancy || []).map((item) => item.tenancy_id),
            ...(primary || []).map((item) => item.id),
          ]);
          if (!tenancyIds.has(requestedTenancyId)) {
            return json({ error: 'Tenancy not found or not linked to this account' }, 404);
          }
          query = query.eq('tenancy_id', requestedTenancyId);
        }
      }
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
          pdf_url: await createAuthorizedStorageUrl(admin, 'receipts', objectPath, 180, 'receipts'),
        };
      }));
      return json({ receipts });
    }

    if (path === 'deposits' && method === 'GET') {
      const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
      let tenancies = [];
      if (profile?.role === 'landlord') {
        let query = admin.from('tenancies')
          .select('id,landlord_id,tenant_id,property_id,building_id,deposit_amount,status,start_date,end_date')
          .eq('landlord_id', user.id);
        if (requestedTenancyId) query = query.eq('id', requestedTenancyId);
        const { data, error } = await query;
        if (error) return json({ error: error.message }, 500);
        tenancies = data || [];
      } else if (profile?.role === 'tenant') {
        const { data: occupancy, error: occupancyError } = await admin.from('tenancy_occupants')
          .select('tenancy_id').eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const { data: primary, error: primaryError } = await admin.from('tenancies')
          .select('id').eq('tenant_id', user.id);
        if (primaryError) return json({ error: primaryError.message }, 500);
        const ids = [...new Set([
          ...(occupancy || []).map((item) => item.tenancy_id),
          ...(primary || []).map((item) => item.id),
        ].filter(Boolean))];
        if (requestedTenancyId && !ids.includes(requestedTenancyId)) {
          return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        }
        if (ids.length) {
          let query = admin.from('tenancies')
            .select('id,landlord_id,tenant_id,property_id,building_id,deposit_amount,status,start_date,end_date')
            .in('id', requestedTenancyId ? [requestedTenancyId] : ids);
          const { data, error } = await query;
          if (error) return json({ error: error.message }, 500);
          tenancies = data || [];
        }
      } else {
        return json({ error: 'Tenant or landlord access required' }, 403);
      }

      const propertyIds = [...new Set(tenancies.map((tenancy) => tenancy.property_id).filter(Boolean))];
      const { data: properties, error: propertiesError } = propertyIds.length
        ? await admin.from('properties').select('id,name,unit_name,address_line1').in('id', propertyIds)
        : { data: [], error: null };
      if (propertiesError) return json({ error: propertiesError.message }, 500);
      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const depositAccounts = await Promise.all(tenancies.map(async (tenancy) => {
        const { data: transactions, error } = await admin.from('deposit_transactions')
          .select('*').eq('tenancy_id', tenancy.id)
          .order('transaction_date', { ascending: false }).order('created_at', { ascending: false });
        if (error) throw new Error(error.message);
        const rows = transactions || [];
        const received = rows.filter((item) => item.transaction_type === 'received')
          .reduce((sum, item) => sum + Number(item.amount || 0), 0);
        const refunded = rows.filter((item) => item.transaction_type === 'refund')
          .reduce((sum, item) => sum + Number(item.amount || 0), 0);
        const deducted = rows.filter((item) => item.transaction_type === 'deduction')
          .reduce((sum, item) => sum + Number(item.amount || 0), 0);
        const agreed = Number(tenancy.deposit_amount || 0);
        const history = await Promise.all(rows.map(async (item) => {
          const { evidence_path, ...safeTransaction } = item;
          return {
            ...safeTransaction,
            evidence_url: evidence_path
              ? await createAuthorizedStorageUrl(admin, 'payment-evidence', evidence_path, 180, evidence_path.split('/')[0])
              : null,
          };
        }));
        return {
          tenancy_id: tenancy.id,
          property_id: tenancy.property_id,
          property_label: propertyById.get(tenancy.property_id)?.name
            || propertyById.get(tenancy.property_id)?.unit_name
            || propertyById.get(tenancy.property_id)?.address_line1
            || 'Property',
          agreed_amount: agreed,
          received_amount: received,
          outstanding_amount: Math.max(0, agreed - received),
          refunded_amount: refunded,
          deducted_amount: deducted,
          status: agreed <= 0
            ? 'not_set'
            : refunded + deducted >= received && received >= agreed
              ? 'returned_or_deducted'
              : received >= agreed
                ? (refunded + deducted > 0 ? 'partially_returned' : 'received')
                : received > 0
                  ? 'partially_received'
                  : 'outstanding',
          transactions: history,
        };
      }));
      return json({ deposits: depositAccounts });
    }

    if (path === 'deposits' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can record deposit transactions' }, 403);
      const body = await request.json();
      const tenancyId = String(body.tenancy_id || '');
      const transactionType = String(body.transaction_type || '');
      const amount = Number(body.amount);
      const idempotencyKey = String(body.idempotency_key || '');
      if (!tenancyId || !['received', 'refund', 'deduction'].includes(transactionType)) {
        return json({ error: 'Tenancy and a valid deposit transaction type are required' }, 400);
      }
      if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) !== amount * 100) {
        return json({ error: 'Deposit amount must be positive with no more than two decimal places' }, 400);
      }
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey)) {
        return json({ error: 'Invalid deposit idempotency key' }, 400);
      }
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
        .select('id,landlord_id,tenant_id').eq('id', tenancyId).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy || tenancy.landlord_id !== user.id) return json({ error: 'Tenancy not found or not authorized' }, 403);
      let evidencePath = null;
      if (body.evidence_path) {
        try {
          evidencePath = await inspectPaymentEvidenceStorageObject(admin, user.id, body.evidence_path);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
      }
      const transactionDate = body.transaction_date || new Date().toISOString().slice(0, 10);
      const parsedTransactionDate = /^\d{4}-\d{2}-\d{2}$/.test(transactionDate)
        ? new Date(`${transactionDate}T00:00:00Z`)
        : null;
      if (!parsedTransactionDate || parsedTransactionDate.toISOString().slice(0, 10) !== transactionDate) {
        return json({ error: 'A valid transaction date is required' }, 400);
      }
      const normalizedDescription = String(body.description || '').slice(0, 2000).trim() || null;
      const { data: duplicate, error: duplicateError } = await admin.from('deposit_transactions')
        .select('*').eq('created_by', user.id).eq('idempotency_key', idempotencyKey).maybeSingle();
      if (duplicateError) return json({ error: duplicateError.message }, 500);
      if (duplicate) {
        if (duplicate.tenancy_id !== tenancyId
          || duplicate.transaction_type !== transactionType
          || Number(duplicate.amount) !== amount
          || duplicate.transaction_date !== transactionDate
          || duplicate.description !== normalizedDescription
          || duplicate.evidence_path !== evidencePath) {
          return json({ error: 'Idempotency key was already used for a different deposit transaction' }, 409);
        }
        await createDepositNotifications(admin, duplicate, tenancy, amount);
        const { evidence_path: duplicateEvidencePath, ...safeDuplicate } = duplicate;
        return json({
          transaction: {
            ...safeDuplicate,
            evidence_url: duplicateEvidencePath
              ? await createAuthorizedStorageUrl(admin, 'payment-evidence', duplicateEvidencePath, 180, user.id)
              : null,
          },
          duplicate: true,
        });
      }
      const { data: transaction, error: transactionError } = await admin.rpc('record_deposit_transaction', {
        p_tenancy_id: tenancyId,
        p_actor_id: user.id,
        p_transaction_type: transactionType,
        p_amount: amount,
        p_transaction_date: transactionDate,
        p_description: normalizedDescription,
        p_evidence_path: evidencePath,
        p_idempotency_key: idempotencyKey,
      });
      if (transactionError) {
        const statusCode = transactionError.code === '42501' ? 403 : transactionError.code === '23505' ? 409 : 400;
        return json({ error: transactionError.message }, statusCode);
      }
      await createDepositNotifications(admin, transaction, tenancy, amount);
      const { evidence_path: savedEvidencePath, ...safeTransaction } = transaction;
      return json({
        transaction: {
          ...safeTransaction,
          evidence_url: savedEvidencePath
            ? await createAuthorizedStorageUrl(admin, 'payment-evidence', savedEvidencePath, 180, user.id)
            : null,
        },
      }, 201);
    }

    // ===== REFERENCES =====
    if (path === 'references' && method === 'GET') {
      const { data, error } = await admin
        .from('references')
        .select('*')
        .order('created_at', { ascending: false });
      if (error) return json({ error: error.message }, 500);
      const applicationIds = [...new Set((data || []).map((item) => item.application_id).filter(Boolean))];
      if (!applicationIds.length) return json({ references: [] });
      const { data: applications, error: applicationsError } = await admin
        .from('applications')
        .select('id,applicant_id,property_id')
        .in('id', applicationIds);
      if (applicationsError) return json({ error: applicationsError.message }, 500);
      const propertyIds = [...new Set((applications || []).map((item) => item.property_id).filter(Boolean))];
      let ownedPropertyIds = new Set();
      if (profile?.role === 'landlord' && propertyIds.length) {
        const { data: ownedProperties, error: ownedError } = await admin
          .from('properties')
          .select('id')
          .in('id', propertyIds)
          .eq('landlord_id', user.id);
        if (ownedError) return json({ error: ownedError.message }, 500);
        ownedPropertyIds = new Set((ownedProperties || []).map((item) => item.id));
      }
      const allowedApplicationIds = new Set(
        (applications || [])
          .filter((application) => profile?.role === 'landlord'
            ? ownedPropertyIds.has(application.property_id)
            : application.applicant_id === user.id)
          .map((application) => application.id)
      );
      return json({
        references: (data || []).filter((item) => allowedApplicationIds.has(item.application_id)),
      });
    }

    if (path === 'references' && method === 'POST') {
      const body = await request.json();
      const { application_id, provider_email, provider_name, reference_text } = body;
      if (!application_id || !provider_email) return json({ error: 'application_id and provider_email required' }, 400);
      const normalizedProviderEmail = normalizeEmail(provider_email);
      if (!normalizedProviderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedProviderEmail)) {
        return json({ error: 'A valid provider email is required' }, 400);
      }
      const { data: application, error: applicationError } = await admin
        .from('applications')
        .select('id,applicant_id,property_id')
        .eq('id', application_id)
        .maybeSingle();
      if (applicationError) return json({ error: applicationError.message }, 500);
      if (!application) return json({ error: 'Application not found' }, 404);
      if (profile?.role === 'landlord') {
        const { data: ownedProperty, error: ownedError } = await admin
          .from('properties')
          .select('id')
          .eq('id', application.property_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (ownedError) return json({ error: ownedError.message }, 500);
        if (!ownedProperty) return json({ error: 'Not authorized for this application' }, 403);
      } else if (application.applicant_id !== user.id) {
        return json({ error: 'Not authorized for this application' }, 403);
      }
      const { data, error } = await admin.from('references').insert({
        application_id,
        requester_id: user.id,
        provider_email: normalizedProviderEmail,
        provider_name: String(provider_name || '').trim().slice(0, 160) || null,
        reference_text: String(reference_text || '').trim().slice(0, 5000) || null,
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
      const { data: application, error: applicationError } = await admin
        .from('applications')
        .select('id,applicant_id,property_id')
        .eq('id', existing.application_id)
        .maybeSingle();
      if (applicationError) return json({ error: applicationError.message }, 500);
      if (!application) return json({ error: 'Application not found' }, 404);
      let authorized = existing.requester_id === user.id || application.applicant_id === user.id;
      if (profile?.role === 'landlord') {
        const { data: ownedProperty } = await admin
          .from('properties')
          .select('id')
          .eq('id', application.property_id)
          .eq('landlord_id', user.id)
          .maybeSingle();
        authorized = authorized || Boolean(ownedProperty);
      }
      if (!authorized) return json({ error: 'Not authorized' }, 403);
      const nextStatus = body.status === undefined ? existing.status : String(body.status).trim();
      if (!['pending', 'completed', 'declined'].includes(nextStatus)) {
        return json({ error: 'Invalid reference status' }, 400);
      }
      const { data, error } = await admin.from('references').update({
        status: nextStatus,
        reference_text: body.reference_text === undefined
          ? existing.reference_text
          : String(body.reference_text).trim().slice(0, 5000),
        updated_at: new Date().toISOString(),
      }).eq('id', referenceId).select().single();
      if (error) return json({ error: error.message }, 400);
      return json({ reference: data });
    }

    // ===== DOCUMENTS =====
    if (path === 'documents' && method === 'GET') {
      if (!['landlord', 'tenant'].includes(profile?.role)) return json({ documents: [] });
      const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
      let linkedTenancy = null;
      if (requestedTenancyId) {
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('id,landlord_id,property_id,building_id')
          .eq('id', requestedTenancyId)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('tenancy_id', requestedTenancyId)
          .eq('user_id', user.id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        const permitted = profile.role === 'landlord'
          ? tenancy?.landlord_id === user.id
          : Boolean(occupant);
        if (!permitted) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        linkedTenancy = tenancy;
      }

      const { data: allOwnDocuments, error: ownDocumentsError } = await admin.from('documents')
        .select('*').eq('user_id', user.id).order('created_at', { ascending: false });
      if (ownDocumentsError) return json({ error: ownDocumentsError.message }, 500);
      let ownDocuments = allOwnDocuments || [];
      if (requestedTenancyId) {
        ownDocuments = ownDocuments.filter((document) => document.tenancy_id === requestedTenancyId
          || (!document.tenancy_id && (
            (linkedTenancy.property_id && document.property_id === linkedTenancy.property_id)
            || (linkedTenancy.building_id && document.building_id === linkedTenancy.building_id)
          )));
      }

      let shareQuery = admin.from('document_shares')
        .select('id,document_id,tenancy_id,recipient_id,recipient_role,shared_by,shared_at,revoked_by,revoked_at,revoke_reason')
        .eq('recipient_id', user.id)
        .eq('recipient_role', profile.role)
        .is('revoked_at', null);
      if (requestedTenancyId) shareQuery = shareQuery.eq('tenancy_id', requestedTenancyId);
      const { data: receivedShares, error: shareError } = await shareQuery;
      if (shareError) return json({ error: shareError.message }, 500);
      const sharedDocumentIds = [...new Set((receivedShares || []).map((share) => share.document_id))];
      const { data: sharedDocuments, error: sharedDocumentsError } = sharedDocumentIds.length
        ? await admin.from('documents').select('*').in('id', sharedDocumentIds)
        : { data: [], error: null };
      if (sharedDocumentsError) return json({ error: sharedDocumentsError.message }, 500);

      const byId = new Map();
      for (const document of ownDocuments || []) byId.set(document.id, document);
      for (const document of sharedDocuments || []) {
        if (!document.archived_at) byId.set(document.id, document);
      }
      const rawDocuments = [...byId.values()].sort((left, right) =>
        new Date(right.created_at || 0).getTime() - new Date(left.created_at || 0).getTime());
      const documentIds = rawDocuments.map((document) => document.id);
      const [{ data: shareRows, error: historyShareError }, { data: reviewRows, error: reviewError },
        { data: versions, error: versionsError }, { data: auditRows, error: auditError }] = documentIds.length
        ? await Promise.all([
          admin.from('document_shares')
            .select('id,document_id,tenancy_id,recipient_id,recipient_role,shared_by,shared_at,revoked_by,revoked_at,revoke_reason')
            .in('document_id', documentIds),
          admin.from('document_review_history').select('*').in('document_id', documentIds).order('reviewed_at', { ascending: false }),
          admin.from('document_versions').select('id,document_id,version_number,original_filename,stored_filename,mime_type,file_size_bytes,name,description,document_type,review_status,review_comment,replaced_by,replaced_at')
            .in('document_id', documentIds).order('version_number', { ascending: false }),
          admin.from('document_audit_events').select('id,document_id,actor_id,event_type,event_data,created_at')
            .in('document_id', documentIds).order('created_at', { ascending: false }),
        ])
        : [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }, { data: [], error: null }];
      if (historyShareError || reviewError || versionsError || auditError) {
        return json({ error: historyShareError?.message || reviewError?.message || versionsError?.message || auditError?.message }, 500);
      }
      const reviewerIds = [...new Set((reviewRows || []).map((row) => row.reviewer_id).filter(Boolean))];
      const { data: reviewerProfiles, error: reviewerProfilesError } = reviewerIds.length
        ? await admin.from('profiles').select('id,name').in('id', reviewerIds)
        : { data: [], error: null };
      if (reviewerProfilesError) return json({ error: reviewerProfilesError.message }, 500);
      const reviewerById = new Map((reviewerProfiles || []).map((reviewer) => [reviewer.id, reviewer.name]));

      const responseDocuments = await Promise.all(rawDocuments.map(async (document) => {
        const isOwner = document.user_id === user.id || document.owner_id === user.id;
        const allowedShares = (shareRows || []).filter((share) => share.document_id === document.id
          && (isOwner || share.recipient_id === user.id || share.shared_by === user.id));
        const storageReference = document.file_path || document.file_url;
        const fileUrl = storageReference
          ? await createAuthorizedStorageUrl(admin, 'documents', storageReference, 300, document.owner_id || document.user_id)
          : null;
        return documentResponse(document, fileUrl, {
          shares: allowedShares,
          review_history: (reviewRows || []).filter((row) => row.document_id === document.id)
            .map((row) => ({ ...row, reviewer_name: reviewerById.get(row.reviewer_id) || null })),
          versions: (versions || []).filter((row) => row.document_id === document.id),
          activity: (auditRows || []).filter((row) => row.document_id === document.id),
          selected_tenancy_id: requestedTenancyId || document.tenancy_id || null,
        });
      }));
      return json({ documents: responseDocuments, tenancy: linkedTenancy });
    }

    if (path === 'documents' && method === 'POST') {
      if (!['landlord', 'tenant'].includes(profile?.role)) return json({ error: 'Only landlords and tenants can upload documents' }, 403);
      const body = await request.json();
      const name = String(body.name || '').trim();
      const description = String(body.description || '').trim();
      const documentType = String(body.document_type || 'other').trim();
      if (!name || name.length > 160) return json({ error: 'Document name is required and must be 160 characters or fewer' }, 400);
      if (description.length > 5000) return json({ error: 'Description must be 5,000 characters or fewer' }, 400);
      if (!isDocumentCategory(documentType)) return json({ error: 'Unsupported document category' }, 400);
      if (!body.file_path) return json({ error: 'A document file is required' }, 400);
      const requestId = body.request_id || randomUUID();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
        return json({ error: 'Invalid upload request ID' }, 400);
      }

      const { data: priorDocument, error: priorError } = await admin.from('documents')
        .select('*').eq('user_id', user.id).eq('request_id', requestId).maybeSingle();
      if (priorError) return json({ error: priorError.message }, 500);
      if (priorDocument) {
        const priorUrl = priorDocument.file_path
          ? await createAuthorizedStorageUrl(admin, 'documents', priorDocument.file_path, 300, priorDocument.owner_id || user.id)
          : null;
        return json({ document: documentResponse(priorDocument, priorUrl), duplicate: true }, 200);
      }

      let storedFile;
      try {
        storedFile = await inspectDocumentStorageObject(admin, user.id, body.file_path);
      } catch (error) {
        return json({ error: error.message }, 400);
      }

      const suppliedTenancyId = body.tenancy_id || null;
      const suppliedPropertyId = body.property_id || null;
      const suppliedBuildingId = body.building_id || null;
      const roomId = body.room_id || null;
      const communalAreaId = body.communal_area_id || null;
      const applicationId = body.application_id || null;
      const replacementOf = body.replacement_of || null;
      let tenancy = null;
      let propertyId = suppliedPropertyId;
      let buildingId = suppliedBuildingId;

      if (applicationId) {
        const { data: application, error: applicationError } = await admin
          .from('applications')
          .select('id,applicant_id,landlord_id,property_id,status')
          .eq('id', applicationId)
          .maybeSingle();
        if (applicationError) return json({ error: applicationError.message }, 500);
        if (!application) return json({ error: 'Application not found' }, 404);
        if (profile.role === 'tenant' && application.applicant_id !== user.id) {
          return json({ error: 'Not authorized for this application' }, 403);
        }
        if (profile.role === 'landlord' && application.landlord_id !== user.id) {
          return json({ error: 'Not authorized for this application' }, 403);
        }
        if (!propertyId) propertyId = application.property_id;
      }
      if (replacementOf) {
        const { data: prior, error: priorError } = await admin
          .from('documents')
          .select('id,application_id,user_id')
          .eq('id', replacementOf)
          .maybeSingle();
        if (priorError) return json({ error: priorError.message }, 500);
        if (!prior || prior.application_id !== applicationId
          || (profile.role === 'tenant' && prior.user_id !== user.id)) {
          return json({ error: 'Replacement document is not authorized for this application' }, 403);
        }
      }

      if (profile.role === 'tenant') {
        if (!suppliedTenancyId) return json({ error: 'Select a linked tenancy for this document' }, 400);
        const { data, error } = await admin.from('tenancies')
          .select('id,landlord_id,property_id,building_id')
          .eq('id', suppliedTenancyId)
          .maybeSingle();
        if (error) return json({ error: error.message }, 500);
        tenancy = data;
        const { data: occupant, error: occupantError } = await admin.from('tenancy_occupants')
          .select('id').eq('tenancy_id', suppliedTenancyId).eq('user_id', user.id).maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!tenancy || !occupant) return json({ error: 'Not authorized for this tenancy' }, 403);
        if (!propertyId) propertyId = tenancy.property_id;
        buildingId = buildingId || tenancy.building_id;
      } else if (suppliedTenancyId) {
        const { data, error } = await admin.from('tenancies')
          .select('id,landlord_id,property_id,building_id')
          .eq('id', suppliedTenancyId)
          .eq('landlord_id', user.id)
          .maybeSingle();
        if (error) return json({ error: error.message }, 500);
        if (!data) return json({ error: 'Not authorized for this tenancy' }, 403);
        tenancy = data;
        if (!propertyId) propertyId = tenancy.property_id;
        buildingId = buildingId || tenancy.building_id;
      }

      let property = null;
      if (propertyId) {
        const { data, error } = await admin.from('properties')
          .select('id,landlord_id,building_id')
          .eq('id', propertyId)
          .maybeSingle();
        if (error) return json({ error: error.message }, 500);
        property = data;
        if (!property) return json({ error: 'Property not found' }, 404);
        if (profile.role === 'landlord' && property.landlord_id !== user.id) {
          return json({ error: 'Not authorized for this property' }, 403);
        }
        if (profile.role === 'tenant' && (!tenancy
          || (tenancy.property_id !== property.id && (!tenancy.building_id || tenancy.building_id !== property.building_id))
          || tenancy.landlord_id !== property.landlord_id)) {
          return json({ error: 'Property is not linked to the selected tenancy' }, 403);
        }
        buildingId = buildingId || property.building_id;
      }
      if (tenancy && property) {
        let compatible;
        try {
          compatible = await documentMatchesTenancy(admin, {
            tenancy_id: suppliedTenancyId,
            property_id: property.id,
            building_id: property.building_id,
          }, tenancy);
        } catch (error) {
          return json({ error: error.message }, 500);
        }
        if (!compatible) return json({ error: 'Property is not compatible with the selected tenancy' }, 403);
      }
      if (buildingId) {
        const { data: building, error } = await admin.from('buildings')
          .select('id,landlord_id').eq('id', buildingId).maybeSingle();
        if (error) return json({ error: error.message }, 500);
        if (!building || building.landlord_id !== (tenancy?.landlord_id || user.id)
          || (property && property.building_id !== building.id)
          || (tenancy?.building_id && tenancy.building_id !== building.id)) {
          return json({ error: 'Building is not linked to this account and document association' }, 403);
        }
      }
      if (roomId) {
        const { data: room, error } = await admin.from('rooms')
          .select('id,property_id').eq('id', roomId).maybeSingle();
        if (error) return json({ error: error.message }, 500);
        if (!room) return json({ error: 'Room not found' }, 404);
        if (!propertyId) propertyId = room.property_id;
        if (room.property_id !== propertyId) return json({ error: 'Room is not part of the selected property' }, 403);
        const { data: roomProperty, error: roomPropertyError } = await admin.from('properties')
          .select('id,landlord_id,building_id').eq('id', room.property_id).maybeSingle();
        if (roomPropertyError) return json({ error: roomPropertyError.message }, 500);
        let roomCompatible = true;
        if (roomProperty && tenancy) {
          try {
            roomCompatible = await documentMatchesTenancy(admin, {
              tenancy_id: suppliedTenancyId,
              property_id: roomProperty.id,
              building_id: roomProperty.building_id,
            }, tenancy);
          } catch (error) {
            return json({ error: error.message }, 500);
          }
        }
        if (!roomProperty || roomProperty.landlord_id !== (tenancy?.landlord_id || user.id) || !roomCompatible) {
          return json({ error: 'Room is not linked to this account and tenancy' }, 403);
        }
        if (tenancy) {
          const { data: assignment, error: assignmentError } = await admin.from('tenancy_room_assignments')
            .select('id').eq('tenancy_id', tenancy.id).eq('room_id', roomId).limit(1).maybeSingle();
          if (assignmentError) return json({ error: assignmentError.message }, 500);
          if (!assignment) return json({ error: 'Room is not assigned to the selected tenancy' }, 403);
        }
      }
      if (communalAreaId) {
        const { data: area, error } = await admin.from('communal_areas')
          .select('id,building_id,property_id').eq('id', communalAreaId).maybeSingle();
        if (error) return json({ error: error.message }, 500);
        const areaMatches = area && (
          (area.property_id && area.property_id === propertyId)
          || (area.building_id && area.building_id === buildingId)
        );
        if (!areaMatches) return json({ error: 'Communal area is not linked to the selected property or building' }, 403);
      }

      const originalFilename = sanitizeOriginalFilename(body.original_filename || body.filename || '');
      const fileUrl = await createAuthorizedStorageUrl(admin, 'documents', storedFile.path, 300, user.id);
      const documentInsert = {
        user_id: user.id,
        owner_id: user.id,
        uploader_role: profile.role,
        name,
        description: description || null,
        document_type: documentType,
        original_filename: originalFilename,
        stored_filename: storedFile.path.split('/').pop(),
        mime_type: storedFile.mimeType,
        file_size_bytes: storedFile.size,
        version: 1,
        request_id: requestId,
        property_id: propertyId,
        building_id: buildingId,
        room_id: roomId,
        communal_area_id: communalAreaId,
        tenancy_id: suppliedTenancyId,
        application_id: applicationId,
        replacement_of: replacementOf,
        replacement_reason: replacementOf ? String(body.replacement_reason || '').trim() || null : null,
        file_path: storedFile.path,
        file_url: null,
        shared_with_tenant: false,
        shared_at: null,
        shared_by: null,
        review_status: profile.role === 'tenant' ? 'pending_review' : 'approved',
      };
      const { data: inserted, error: insertError } = await admin.from('documents')
        .insert(documentInsert).select().single();
      if (insertError?.code === '23505') {
        const { data: duplicate, error: duplicateError } = await admin.from('documents')
          .select('*').eq('user_id', user.id).eq('request_id', requestId).maybeSingle();
        if (duplicateError) return json({ error: duplicateError.message }, 500);
        if (duplicate) {
          const duplicateUrl = duplicate.file_path
            ? await createAuthorizedStorageUrl(admin, 'documents', duplicate.file_path, 300, duplicate.owner_id || user.id)
            : null;
          return json({ document: documentResponse(duplicate, duplicateUrl), duplicate: true }, 200);
        }
      }
      if (insertError) return json({ error: insertError.message }, 400);
      return json({ document: documentResponse(inserted, fileUrl) }, 201);
    }

    if (path === 'documents/extract' && method === 'POST') {
      const body = await request.json();
      const { document_type, raw_text } = body;
      if (!raw_text) return json({ error: 'raw_text required' }, 400);
      const metadata = await aiExtractDocumentMetadata(document_type || 'generic', raw_text);
      return json({ metadata });
    }

    const documentVersionDownloadMatch = path.match(/^documents\/([^/]+)\/versions\/([^/]+)\/download$/);
    if (documentVersionDownloadMatch && method === 'GET') {
      const [, documentId, versionNumber] = documentVersionDownloadMatch;
      const { data: document, error: documentError } = await admin.from('documents')
        .select('*').eq('id', documentId).maybeSingle();
      if (documentError) return json({ error: documentError.message }, 500);
      if (!document || !await documentIsAccessibleToUser(admin, document, user.id)) {
        return json({ error: 'Document version not found' }, 404);
      }
      const { data: version, error: versionError } = await admin.from('document_versions')
        .select('file_path').eq('document_id', documentId).eq('version_number', versionNumber).maybeSingle();
      if (versionError) return json({ error: versionError.message }, 500);
      if (!version?.file_path) return json({ error: 'Document version file is unavailable' }, 404);
      const signedUrl = await createAuthorizedStorageUrl(
        admin, 'documents', version.file_path, 300, document.owner_id || document.user_id,
      );
      return json({ file_url: signedUrl, expires_in: 300 });
    }

    const documentActionMatch = path.match(/^documents\/([^/]+)\/(share|revoke|download)$/);
    if (documentActionMatch) {
      const documentId = documentActionMatch[1];
      const action = documentActionMatch[2];
      const { data: document, error: documentError } = await admin.from('documents')
        .select('*').eq('id', documentId).maybeSingle();
      if (documentError) return json({ error: documentError.message }, 500);
      if (!document) return json({ error: 'Document not found' }, 404);
      const isOwner = document.user_id === user.id || document.owner_id === user.id;

      if (method === 'GET' && action === 'download') {
        if (!await documentIsAccessibleToUser(admin, document, user.id)) return json({ error: 'Document not found' }, 404);
        if (!document.file_path && !document.file_url) return json({ error: 'Document file is unavailable' }, 404);
        const signedUrl = await createAuthorizedStorageUrl(
          admin, 'documents', document.file_path || document.file_url, 300, document.owner_id || document.user_id,
        );
        return json({ file_url: signedUrl, expires_in: 300 });
      }

      if (method === 'POST' && action === 'share') {
        if (!isOwner || document.archived_at) return json({ error: 'Only the document owner can share an active document' }, 403);
        const body = await request.json();
        const tenancyId = body.tenancy_id;
        if (!tenancyId) return json({ error: 'Select a linked tenancy before sharing' }, 400);
        const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
          .select('id,landlord_id,property_id,building_id')
          .eq('id', tenancyId).maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancy) return json({ error: 'Tenancy not found' }, 404);
        let compatible;
        try {
          compatible = await documentMatchesTenancy(admin, document, tenancy);
        } catch (error) {
          return json({ error: error.message }, 500);
        }
        if (!compatible) return json({ error: 'Document property is not compatible with this tenancy' }, 403);

        let recipientIds = [];
        let recipientRole;
        if (profile?.role === 'landlord') {
          if (document.user_id !== user.id || tenancy.landlord_id !== user.id) {
            return json({ error: 'Only your own document can be shared with a tenancy in your portfolio' }, 403);
          }
          const { data: occupants, error: occupantError } = await admin.from('tenancy_occupants')
            .select('user_id').eq('tenancy_id', tenancyId).not('user_id', 'is', null);
          if (occupantError) return json({ error: occupantError.message }, 500);
          const eligibleIds = [...new Set((occupants || []).map((occupant) => occupant.user_id).filter(Boolean))];
          const requestedIds = body.recipient_ids;
          if (requestedIds !== undefined && (!Array.isArray(requestedIds) || requestedIds.length === 0
            || requestedIds.some((id) => !eligibleIds.includes(id)))) {
            return json({ error: 'Select one or more eligible occupants for this tenancy' }, 400);
          }
          recipientIds = requestedIds || eligibleIds;
          recipientRole = 'tenant';
        } else if (profile?.role === 'tenant') {
          if (document.user_id !== user.id || document.uploader_role !== 'tenant') {
            return json({ error: 'Only your own tenant documents can be submitted' }, 403);
          }
          const { data: occupant, error: occupantError } = await admin.from('tenancy_occupants')
            .select('id').eq('tenancy_id', tenancyId).eq('user_id', user.id).maybeSingle();
          if (occupantError) return json({ error: occupantError.message }, 500);
          if (!occupant) return json({ error: 'This landlord is not linked to your account' }, 403);
          if (body.recipient_ids !== undefined) return json({ error: 'Tenant document recipients are derived from the verified tenancy' }, 400);
          recipientIds = [tenancy.landlord_id];
          recipientRole = 'landlord';
        } else {
          return json({ error: 'Not authorized to share documents' }, 403);
        }
        if (!recipientIds.length) return json({ error: 'No eligible, linked recipients are available' }, 400);

        const createdShares = [];
        for (const recipientId of recipientIds) {
          const { data: existingShare, error: existingShareError } = await admin.from('document_shares')
            .select('*').eq('document_id', documentId).eq('tenancy_id', tenancyId)
            .eq('recipient_id', recipientId).is('revoked_at', null).maybeSingle();
          if (existingShareError) return json({ error: existingShareError.message }, 500);
          if (existingShare) {
            createdShares.push(existingShare);
            continue;
          }
          const { data: share, error: insertShareError } = await admin.from('document_shares').insert({
            document_id: documentId,
            tenancy_id: tenancyId,
            recipient_id: recipientId,
            recipient_role: recipientRole,
            shared_by: user.id,
          }).select().single();
          if (insertShareError) {
            if (insertShareError.code === '23505') continue;
            return json({ error: insertShareError.message }, 400);
          }
          createdShares.push(share);
          await createDocumentNotification(admin, {
            userId: recipientId,
            type: recipientRole === 'landlord' ? 'document_submitted' : 'document_shared',
            message: recipientRole === 'landlord'
              ? `A tenant submitted “${document.name}” for your review.`
              : `A document was shared with you: “${document.name}”.`,
            eventKey: `document_share:${share.id}`,
            data: { document_id: documentId, tenancy_id: tenancyId, share_id: share.id },
          });
        }
        if (recipientRole === 'tenant') {
          const { error: updateError } = await admin.from('documents').update({
            shared_with_tenant: true,
            shared_at: new Date().toISOString(),
            shared_by: user.id,
            updated_at: new Date().toISOString(),
          }).eq('id', documentId);
          if (updateError) return json({ error: updateError.message }, 500);
        } else {
          const { error: updateError } = await admin.from('documents').update({
            review_status: 'pending_review',
            review_comment: null,
            reviewed_by: null,
            reviewed_at: null,
            updated_at: new Date().toISOString(),
          }).eq('id', documentId);
          if (updateError) return json({ error: updateError.message }, 500);
        }
        return json({ shares: createdShares });
      }

      if (method === 'POST' && action === 'revoke') {
        const body = await request.json();
        if (!body.share_id) return json({ error: 'Share ID is required' }, 400);
        const { data: share, error: shareError } = await admin.from('document_shares')
          .select('*').eq('id', body.share_id).eq('document_id', documentId).maybeSingle();
        if (shareError) return json({ error: shareError.message }, 500);
        if (!share || share.revoked_at) return json({ error: 'Active share not found' }, 404);
        const canRevoke = share.shared_by === user.id
          && ((profile?.role === 'landlord' && share.recipient_role === 'tenant')
            || (profile?.role === 'tenant' && share.recipient_role === 'landlord'));
        if (!canRevoke || !isOwner) return json({ error: 'Not authorized to revoke this share' }, 403);
        const revokedAt = new Date().toISOString();
        const { data: revokedShare, error: revokeError } = await admin.from('document_shares')
          .update({ revoked_by: user.id, revoked_at: revokedAt, revoke_reason: String(body.reason || '').trim() || null })
          .eq('id', share.id).is('revoked_at', null).select().single();
        if (revokeError) return json({ error: revokeError.message }, 500);
        if (share.recipient_role === 'tenant') {
          const { data: activeShares, error: activeShareError } = await admin.from('document_shares')
            .select('id').eq('document_id', documentId).eq('recipient_role', 'tenant').is('revoked_at', null);
          if (activeShareError) return json({ error: activeShareError.message }, 500);
          if (!activeShares?.length) {
            const { error: legacyUpdateError } = await admin.from('documents').update({
              shared_with_tenant: false,
              shared_at: null,
              shared_by: null,
              updated_at: revokedAt,
            }).eq('id', documentId);
            if (legacyUpdateError) return json({ error: legacyUpdateError.message }, 500);
          }
        }
        return json({ share: revokedShare });
      }
      return json({ error: 'Unsupported document action' }, 405);
    }

    const documentMatch = path.match(/^documents\/([^/]+)$/);
    if (documentMatch && ['PATCH', 'DELETE'].includes(method)) {
      const documentId = documentMatch[1];
      const { data: existing, error: existingError } = await admin.from('documents')
        .select('*').eq('id', documentId).maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Document not found' }, 404);
      const isOwner = existing.user_id === user.id || existing.owner_id === user.id;
      if (!isOwner) return json({ error: 'Only the document owner can update it' }, 403);

      if (method === 'DELETE') {
        if (existing.archived_at) return json({ success: true });
        const archivedAt = new Date().toISOString();
        const { error: revokeError } = await admin.from('document_shares')
          .update({ revoked_by: user.id, revoked_at: archivedAt, revoke_reason: 'Document archived' })
          .eq('document_id', documentId).is('revoked_at', null);
        if (revokeError) return json({ error: revokeError.message }, 500);
        const { error: archiveError } = await admin.from('documents').update({
          archived_at: archivedAt,
          archived_by: user.id,
          shared_with_tenant: false,
          shared_at: null,
          shared_by: null,
          updated_at: archivedAt,
        }).eq('id', documentId);
        if (archiveError) return json({ error: archiveError.message }, 500);
        const { error: auditError } = await admin.from('document_audit_events').insert({
          document_id: documentId,
          actor_id: user.id,
          event_type: 'archived',
          event_data: {},
        });
        if (auditError) return json({ error: auditError.message }, 500);
        return json({ success: true, archived_at: archivedAt });
      }

      const body = await request.json();
      if (body.file_path) {
        let storedFile;
        try {
          storedFile = await inspectDocumentStorageObject(admin, user.id, body.file_path);
        } catch (error) {
          return json({ error: error.message }, 400);
        }
        if (existing.file_path === storedFile.path) {
          const currentUrl = await createAuthorizedStorageUrl(admin, 'documents', storedFile.path, 300, user.id);
          return json({ document: documentResponse(existing, currentUrl), duplicate: true });
        }
        const originalFilename = sanitizeOriginalFilename(body.original_filename || body.filename || '');
        const { data: replaced, error: replaceError } = await admin.rpc('replace_document_version', {
          target_document_id: documentId,
          actor_user_id: user.id,
          replacement_path: storedFile.path,
          replacement_filename: originalFilename,
          replacement_mime_type: storedFile.mimeType,
          replacement_size: storedFile.size,
        });
        if (replaceError) return json({ error: replaceError.message }, 403);
        const { data: activeLandlordShares, error: recipientError } = await admin.from('document_shares')
          .select('id,recipient_id,tenancy_id').eq('document_id', documentId)
          .eq('recipient_role', 'landlord').is('revoked_at', null);
        if (recipientError) return json({ error: recipientError.message }, 500);
        for (const share of activeLandlordShares || []) {
          await createDocumentNotification(admin, {
            userId: share.recipient_id,
            type: 'document_replacement_submitted',
            message: `A replacement version of “${replaced.name}” is ready for review.`,
            eventKey: `document_replacement:${documentId}:${replaced.version}:${share.recipient_id}`,
            data: { document_id: documentId, tenancy_id: share.tenancy_id, version: replaced.version },
          });
        }
        const signedUrl = await createAuthorizedStorageUrl(admin, 'documents', storedFile.path, 300, user.id);
        return json({ document: documentResponse(replaced, signedUrl) });
      }

      if (body.review_status !== undefined) return json({ error: 'Document owners cannot submit review decisions' }, 403);
      const updates = {};
      if (body.name !== undefined) {
        const value = String(body.name).trim();
        if (!value || value.length > 160) return json({ error: 'Name must be 1-160 characters' }, 400);
        updates.name = value;
      }
      if (body.description !== undefined) {
        const value = String(body.description).trim();
        if (value.length > 5000) return json({ error: 'Description must be 5,000 characters or fewer' }, 400);
        updates.description = value || null;
      }
      if (body.document_type !== undefined) {
        if (!isDocumentCategory(body.document_type)) return json({ error: 'Unsupported document category' }, 400);
        updates.document_type = body.document_type;
      }
      if (!Object.keys(updates).length) return json({ error: 'No supported document fields provided' }, 400);
      updates.updated_at = new Date().toISOString();
      const { data: updated, error: updateError } = await admin.from('documents')
        .update(updates).eq('id', documentId).select().single();
      if (updateError) return json({ error: updateError.message }, 500);
      const { error: auditError } = await admin.from('document_audit_events').insert({
        document_id: documentId,
        actor_id: user.id,
        event_type: 'updated',
        event_data: { fields: Object.keys(updates).filter((key) => key !== 'updated_at') },
      });
      if (auditError) return json({ error: auditError.message }, 500);
      const signedUrl = updated.file_path
        ? await createAuthorizedStorageUrl(admin, 'documents', updated.file_path, 300, updated.owner_id || user.id)
        : null;
      return json({ document: documentResponse(updated, signedUrl) });
    }

    const documentReviewMatch = path.match(/^documents\/([^/]+)\/review$/);
    if (documentReviewMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can review tenant submissions' }, 403);
      const documentId = documentReviewMatch[1];
      const body = await request.json();
      const reviewStatus = body.review_status;
      if (!['approved', 'rejected', 'replacement_requested'].includes(reviewStatus)) {
        return json({ error: 'Invalid document review status' }, 400);
      }
      const reviewComment = String(body.review_comment || '').trim();
      if (reviewComment.length > 2000) return json({ error: 'Review comments must be 2,000 characters or fewer' }, 400);
      const { data: reviewed, error: reviewError } = await admin.rpc('record_document_review', {
        target_document_id: documentId,
        actor_user_id: user.id,
        new_review_status: reviewStatus,
        new_review_comment: reviewComment || null,
      });
      if (reviewError) return json({ error: reviewError.message }, 403);
      await createDocumentNotification(admin, {
        userId: reviewed.user_id,
        type: 'document_review_updated',
        message: `Your document “${reviewed.name}” was ${reviewStatus.replace(/_/g, ' ')}.${reviewComment ? ` ${reviewComment}` : ''}`,
        eventKey: `document_review:${documentId}:${reviewed.version}:${reviewed.reviewed_at}`,
        data: { document_id: documentId, tenancy_id: reviewed.tenancy_id, review_status: reviewStatus },
      });
      return json({ document: documentResponse(reviewed, null) });
    }

    // ===== MAINTENANCE =====
    if (path === 'maintenance' && method === 'GET') {
      let query = admin.from('maintenance_requests').select('*').order('created_at', { ascending: false });
      if (profile?.role === 'landlord') {
        const propertyIds = await getUserPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ maintenance_requests: [] });
        query = query.in('property_id', propertyIds);
      } else {
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        const propertyIds = await getTenantPropertyIds(admin, user.id);
        if (propertyIds.length === 0) return json({ maintenance_requests: [] });
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const tenancyIds = [...new Set((occupancy || []).map((item) => item.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ maintenance_requests: [] });
        if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        const { data: linkedTenancies, error: tenancyError } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        const activeTenancyIds = (linkedTenancies || []).filter(tenancyIsActive).map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ maintenance_requests: [] });
        const scopedTenancyIds = requestedTenancyId
          ? activeTenancyIds.filter((id) => id === requestedTenancyId)
          : activeTenancyIds;
        if (!scopedTenancyIds.length) return json({ maintenance_requests: [] });
        query = query.in('property_id', propertyIds).in('tenancy_id', scopedTenancyIds).eq('created_by', user.id);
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
      const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
      if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
      const { data: activeTenancies } = await admin
        .from('tenancies')
        .select('id,property_id,building_id,landlord_id,scope,status,end_date')
        .in('id', tenancyIds);
      const activeTenancyRows = (activeTenancies || []).filter(tenancyIsActive);
      const activeTenancyIds = activeTenancyRows
        .map((tenancy) => tenancy.id)
        .filter((id) => !requestedTenancyId || id === requestedTenancyId);
      if (!activeTenancyIds.length) return json({ inventories: [] });

      const { data: shares, error: shareError } = await admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, shared_at, shared_version, receipt_acknowledged_at, receipt_acknowledged_version, tenant_position, tenant_position_at, tenant_position_version')
        .in('tenancy_id', activeTenancyIds)
        .is('revoked_at', null)
        .order('shared_at', { ascending: false });
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares?.length) return json({ inventories: [] });

      const inventoryIds = [...new Set(shares.map((share) => share.inventory_id))];
      const { data: inventories, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id, building_id, tenancy_id, room_id, communal_area_id, created_by, title, status, photos_json, ai_inventory_json, created_at, updated_at')
        .in('id', inventoryIds);
      if (inventoryError) return json({ error: inventoryError.message }, 500);

      const { data: assignments, error: assignmentsError } = await admin
        .from('tenancy_room_assignments')
        .select('tenancy_id, room_id')
        .in('tenancy_id', activeTenancyIds)
        .is('ended_at', null);
      if (assignmentsError) return json({ error: assignmentsError.message }, 500);
      const activeTenancyById = new Map(activeTenancyRows.map((tenancy) => [tenancy.id, tenancy]));
      const assignedRoomIdsByTenancy = new Map();
      for (const assignment of assignments || []) {
        const roomIds = assignedRoomIdsByTenancy.get(assignment.tenancy_id) || new Set();
        roomIds.add(assignment.room_id);
        assignedRoomIdsByTenancy.set(assignment.tenancy_id, roomIds);
      }
      const inventoryById = new Map((inventories || []).map((inventory) => [inventory.id, inventory]));
      const eligibleShares = shares.filter((share) => {
        const inventory = inventoryById.get(share.inventory_id);
        const tenancy = activeTenancyById.get(share.tenancy_id);
        return inventory?.status !== 'archived'
          && inventoryFitsTenancyScope(inventory, tenancy, assignedRoomIdsByTenancy.get(share.tenancy_id));
      });
      if (!eligibleShares.length) return json({ inventories: [] });
      const eligibleInventoryIds = [...new Set(eligibleShares.map((share) => share.inventory_id))];
      const propertyIds = [...new Set(eligibleShares.map((share) => inventoryById.get(share.inventory_id)?.property_id).filter(Boolean))];
      const roomIds = [...new Set(eligibleShares.map((share) => inventoryById.get(share.inventory_id)?.room_id).filter(Boolean))];
      const communalAreaIds = [...new Set(eligibleShares.map((share) => inventoryById.get(share.inventory_id)?.communal_area_id).filter(Boolean))];
      const creatorIds = [...new Set(eligibleShares.map((share) => inventoryById.get(share.inventory_id)?.created_by).filter(Boolean))];

      const [
        { data: comments, error: commentsError },
        { data: auditEvents, error: auditError },
        { data: properties, error: propertiesError },
        { data: rooms, error: roomsError },
        { data: communalAreas, error: communalAreasError },
        { data: creators, error: creatorsError },
      ] = await Promise.all([
        admin.from('inventory_comments')
          .select('id, inventory_id, tenancy_id, author_id, finding_ref, inventory_version, finding_snapshot, comment_type, body, created_at')
          .in('inventory_id', eligibleInventoryIds)
          .in('tenancy_id', activeTenancyIds)
          .order('created_at', { ascending: true }),
        admin.from('inventory_audit_events')
          .select('id, inventory_id, tenancy_id, actor_id, event_type, event_data, created_at')
          .in('inventory_id', eligibleInventoryIds)
          .in('tenancy_id', activeTenancyIds)
          .order('created_at', { ascending: true }),
        propertyIds.length
          ? admin.from('properties').select('id, name, address_line1, address_line2, city, postcode, unit_name, building_id').in('id', propertyIds)
          : Promise.resolve({ data: [], error: null }),
        roomIds.length
          ? admin.from('rooms').select('id, name').in('id', roomIds)
          : Promise.resolve({ data: [], error: null }),
        communalAreaIds.length
          ? admin.from('communal_areas').select('id, name').in('id', communalAreaIds)
          : Promise.resolve({ data: [], error: null }),
        creatorIds.length
          ? admin.from('profiles').select('id, name').in('id', creatorIds)
          : Promise.resolve({ data: [], error: null }),
      ]);
      if (commentsError || auditError || propertiesError || roomsError || communalAreasError || creatorsError) {
        return json({ error: commentsError?.message || auditError?.message || propertiesError?.message || roomsError?.message || communalAreasError?.message || creatorsError?.message }, 500);
      }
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

      const propertyById = new Map((properties || []).map((property) => [property.id, property]));
      const roomById = new Map((rooms || []).map((room) => [room.id, room]));
      const communalAreaById = new Map((communalAreas || []).map((area) => [area.id, area]));
      const creatorById = new Map((creators || []).map((creator) => [creator.id, creator]));
      const sharedInventories = await Promise.all(eligibleShares.map(async (share) => {
        const inventory = inventoryById.get(share.inventory_id);
        if (!inventory) return null;
        const signedPhotos = await Promise.all((inventory.photos_json || [])
          .map((path) => createAuthorizedStorageUrl(admin, 'property-evidence', path, 900, inventory.created_by || [])));
        const authorIds = [...new Set((commentsByShareKey.get(`${inventory.id}:${share.tenancy_id}`) || []).map((comment) => comment.author_id).filter(Boolean))];
        const commentAuthors = authorIds.length
          ? await admin.from('profiles').select('id, name, role').in('id', authorIds)
          : { data: [], error: null };
        if (commentAuthors.error) throw new Error(commentAuthors.error.message);
        const commentAuthorById = new Map((commentAuthors.data || []).map((author) => [author.id, author]));
        const property = propertyById.get(inventory.property_id) || null;
        return {
          ...inventory,
          ai_inventory_json: publicInventoryDocument(inventory.ai_inventory_json),
          photos: signedPhotos,
          property_label: property?.name || property?.unit_name || property?.address_line1 || 'Property',
          address: [property?.address_line1, property?.address_line2, property?.city, property?.postcode].filter(Boolean).join(', '),
          room_label: roomById.get(inventory.room_id)?.name || null,
          communal_area_label: communalAreaById.get(inventory.communal_area_id)?.name || null,
          creator: creatorById.get(inventory.created_by) || null,
          share,
          comments: (commentsByShareKey.get(`${inventory.id}:${share.tenancy_id}`) || []).map((comment) => ({
            ...comment,
            finding_snapshot: publicInventoryDocument(comment.finding_snapshot),
            author: commentAuthorById.get(comment.author_id) || null,
          })),
          audit_events: eventsByShareKey.get(`${inventory.id}:${share.tenancy_id}`) || [],
        };
      }));
      return json({ inventories: sharedInventories.filter(Boolean) });
    }

    if (path === 'inventories' && method === 'POST') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create inventories' }, 403);
      const body = await request.json();
      const requestId = body.request_id;
      if (typeof body.property_id !== 'string' || !body.property_id) {
        return json({ error: 'property_id is required' }, 400);
      }
      if (typeof requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
        return json({ error: 'A valid request_id is required to prevent duplicate creation' }, 400);
      }
      if (typeof body.title !== 'string' || !body.title.trim() || body.title.trim().length > 200) {
        return json({ error: 'Inventory title must be 1-200 characters' }, 400);
      }
      let association;
      try {
        association = await validateInventoryAssociation(admin, user.id, {
          propertyId: body.property_id,
          tenancyId: body.tenancy_id || null,
          roomId: body.room_id || null,
          communalAreaId: body.communal_area_id || null,
          buildingId: body.building_id || null,
        });
      } catch (error) {
        return json({ error: error.message }, error.message.includes('authorized') ? 403 : 400);
      }
      let photoPaths;
      try {
        photoPaths = validateOwnedStorageReferences(user.id, 'property-evidence', body.photo_paths || []);
      } catch (error) {
        return json({ error: error.message }, 400);
      }
      if (photoPaths.length > 40) return json({ error: 'An inventory may contain at most 40 photos' }, 400);
      const document = {
        ...(body.ai_inventory_json || { summary: '', rooms: [] }),
        source: 'manual',
        review_status: 'draft',
        version: 1,
        review_history: [],
        rooms: Array.isArray(body.ai_inventory_json?.rooms)
          ? body.ai_inventory_json.rooms.map((room) => ({
            ...room,
            walls_condition: room.walls_condition || 'unknown',
            floor_condition: room.floor_condition || 'unknown',
            items: Array.isArray(room.items) ? room.items.map((item) => ({
              ...item,
              condition: item.condition || 'unknown',
            })) : room.items,
          }))
          : body.ai_inventory_json?.rooms,
      };
      const documentError = validateInventoryDocument(document);
      if (documentError) return json({ error: documentError }, 400);

      const { data: duplicate, error: duplicateError } = await admin.from('inventories')
        .select('*')
        .eq('created_by', user.id)
        .eq('request_id', requestId)
        .maybeSingle();
      if (duplicateError) return json({ error: duplicateError.message }, 500);
      if (duplicate) {
        const duplicateMatches = duplicate.property_id === association.property.id
          && duplicate.tenancy_id === (body.tenancy_id || null)
          && duplicate.room_id === (body.room_id || null)
          && duplicate.communal_area_id === (body.communal_area_id || null);
        return duplicateMatches
          ? json({ inventory: duplicate, duplicate: true })
          : json({ error: 'This request_id was already used for a different inventory' }, 409);
      }

      const { data: inventory, error: createError } = await admin.from('inventories').insert({
        property_id: association.property.id,
        building_id: association.buildingId,
        tenancy_id: body.tenancy_id || null,
        room_id: body.room_id || null,
        communal_area_id: body.communal_area_id || null,
        created_by: user.id,
        updated_by: user.id,
        request_id: requestId,
        title: body.title.trim(),
        status: 'draft',
        photos_json: photoPaths,
        ai_inventory_json: document,
      }).select().single();
      if (createError?.code === '23505') {
        const { data: retried, error: retryError } = await admin.from('inventories')
          .select('*')
          .eq('created_by', user.id)
          .eq('request_id', requestId)
          .maybeSingle();
        if (retryError) return json({ error: retryError.message }, 500);
        if (retried && retried.property_id === association.property.id
          && retried.tenancy_id === (body.tenancy_id || null)
          && retried.room_id === (body.room_id || null)
          && retried.communal_area_id === (body.communal_area_id || null)) {
          return json({ inventory: retried, duplicate: true });
        }
        return json({ error: 'This request_id was already used for a different inventory' }, 409);
      }
      if (createError) return json({ error: createError.message }, 400);
      return json({ inventory }, 201);
    }

    const inventoryMatch = path.match(/^inventories\/([^/]+)$/);
    if (inventoryMatch && method === 'GET') {
      const inventoryId = inventoryMatch[1];
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id, building_id, tenancy_id, room_id, communal_area_id, created_by, updated_by, title, status, photos_json, ai_inventory_json, created_at, updated_at')
        .eq('id', inventoryId)
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory) return json({ error: 'Inventory not found' }, 404);
      if (profile?.role === 'tenant' && inventory.status === 'archived') return json({ error: 'Inventory not found' }, 404);

      let sharesQuery = admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, shared_at, shared_version, revoked_at, receipt_acknowledged_at, receipt_acknowledged_version, tenant_position, tenant_position_at, tenant_position_version')
        .eq('inventory_id', inventory.id);
      let tenantAssignedRoomIdsByTenancy = new Map();
      if (profile?.role !== 'landlord') {
        if (profile?.role !== 'tenant') return json({ error: 'Not authorized' }, 403);
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupantError) return json({ error: occupantError.message }, 500);
        const tenancyIds = [...new Set((occupant || []).map((row) => row.tenancy_id).filter(Boolean))];
        if (!tenancyIds.length) return json({ error: 'Not authorized' }, 403);
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) {
          return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        }
        const { data: activeTenancies, error: activeTenancyError } = await admin
          .from('tenancies')
          .select('id,property_id,building_id,scope,status,end_date')
          .in('id', tenancyIds);
        if (activeTenancyError) return json({ error: activeTenancyError.message }, 500);
        const activeTenancyIds = (activeTenancies || [])
          .filter((tenancy) => tenancyIsActive(tenancy) && (!requestedTenancyId || tenancy.id === requestedTenancyId))
          .map((tenancy) => tenancy.id);
        if (!activeTenancyIds.length) return json({ error: 'No active tenancy is linked to this account' }, 403);
        const { data: assignments, error: assignmentsError } = await admin
          .from('tenancy_room_assignments')
          .select('tenancy_id, room_id')
          .in('tenancy_id', activeTenancyIds)
          .is('ended_at', null);
        if (assignmentsError) return json({ error: assignmentsError.message }, 500);
        for (const assignment of assignments || []) {
          const roomIds = tenantAssignedRoomIdsByTenancy.get(assignment.tenancy_id) || new Set();
          roomIds.add(assignment.room_id);
          tenantAssignedRoomIdsByTenancy.set(assignment.tenancy_id, roomIds);
        }
        sharesQuery = sharesQuery.in('tenancy_id', activeTenancyIds).is('revoked_at', null);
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
      let scopedShares = shares || [];
      if (profile?.role === 'tenant') {
        const activeTenancyIds = [...new Set(scopedShares.map((share) => share.tenancy_id))];
        const { data: linkedTenancies, error: linkedTenanciesError } = activeTenancyIds.length
          ? await admin.from('tenancies').select('id,property_id,building_id,scope,status,end_date').in('id', activeTenancyIds)
          : { data: [], error: null };
        if (linkedTenanciesError) return json({ error: linkedTenanciesError.message }, 500);
        const tenancyById = new Map((linkedTenancies || []).map((tenancy) => [tenancy.id, tenancy]));
        scopedShares = scopedShares.filter((share) => inventoryFitsTenancyScope(
          inventory,
          tenancyById.get(share.tenancy_id),
          tenantAssignedRoomIdsByTenancy.get(share.tenancy_id),
        ));
      }
      if (profile?.role === 'tenant' && !scopedShares.length) return json({ error: 'Inventory has not been shared with this tenancy' }, 404);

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
        const tenancyIds = scopedShares.map((share) => share.tenancy_id);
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
      const { data: creator, error: creatorError } = inventory.created_by
        ? await admin.from('profiles').select('id, name').eq('id', inventory.created_by).maybeSingle()
        : { data: null, error: null };
      if (creatorError) return json({ error: creatorError.message }, 500);
      const versions = profile?.role === 'landlord'
        ? await admin.from('inventory_versions').select('version, actor_id, snapshot, created_at').eq('inventory_id', inventory.id).order('version', { ascending: false })
        : { data: [], error: null };
      if (versions.error) return json({ error: versions.error.message }, 500);
      const relatedAuthorIds = [...new Set([
        ...(comments || []).map((comment) => comment.author_id),
        ...(versions.data || []).map((version) => version.actor_id),
      ].filter(Boolean))];
      const { data: relatedAuthors, error: relatedAuthorsError } = relatedAuthorIds.length
        ? await admin.from('profiles').select('id, name, role').in('id', relatedAuthorIds)
        : { data: [], error: null };
      if (relatedAuthorsError) return json({ error: relatedAuthorsError.message }, 500);
      const relatedAuthorById = new Map((relatedAuthors || []).map((author) => [author.id, author]));
      const responsesQuery = admin.from('inventory_responses')
        .select('id, share_id, author_id, response_type, response_value, inventory_version, created_at')
        .eq('inventory_id', inventory.id);
      const responses = profile?.role === 'landlord'
        ? await responsesQuery.order('created_at', { ascending: true })
        : await responsesQuery.eq('author_id', user.id).order('created_at', { ascending: true });
      if (responses.error) return json({ error: responses.error.message }, 500);
      return json({
        inventory: {
          ...inventory,
          ai_inventory_json: profile?.role === 'tenant'
            ? publicInventoryDocument(inventory.ai_inventory_json)
            : inventory.ai_inventory_json,
          photos: signedPhotos,
          creator,
        },
        shares: scopedShares,
        comments: (comments || []).map((comment) => ({
          ...comment,
          finding_snapshot: profile?.role === 'tenant'
            ? publicInventoryDocument(comment.finding_snapshot)
            : comment.finding_snapshot,
          author: relatedAuthorById.get(comment.author_id) || null,
        })),
        audit_events: auditEvents,
        versions: (versions.data || []).map((version) => ({
          ...version,
          actor: relatedAuthorById.get(version.actor_id) || null,
        })),
        responses: responses.data || [],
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
        .select('id, property_id, building_id, tenancy_id, room_id, communal_area_id, status, ai_inventory_json')
        .eq('id', inventoryShareMatch[1])
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory) return json({ error: 'Inventory not found' }, 404);
      if (inventory.status === 'archived') return json({ error: 'Archived inventories cannot be shared' }, 409);
      if (inventory.status !== 'reviewed' || inventory.ai_inventory_json?.review_status !== 'reviewed') {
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
        .select('id, property_id, building_id, landlord_id, scope, status, end_date')
        .eq('id', body.tenancy_id)
        .maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy || tenancy.landlord_id !== user.id || !tenancyIsActive(tenancy)) {
        return json({ error: 'Choose an active tenancy for this property or its building' }, 403);
      }
      const { data: assignmentRows, error: assignmentError } = tenancy.scope === 'room'
        ? await admin.from('tenancy_room_assignments')
          .select('room_id')
          .eq('tenancy_id', tenancy.id)
          .is('ended_at', null)
        : { data: [], error: null };
      if (assignmentError) return json({ error: assignmentError.message }, 500);
      if (!inventoryFitsTenancyScope(inventory, tenancy, new Set((assignmentRows || []).map((row) => row.room_id)))) {
        return json({ error: 'Inventory scope does not match the selected tenancy' }, 403);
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
        .select('id, revoked_at')
        .eq('inventory_id', inventory.id)
        .eq('tenancy_id', tenancy.id)
        .maybeSingle();
      if (existingShareError) return json({ error: existingShareError.message }, 500);
      if (existingShare && !existingShare.revoked_at) {
        return json({ error: 'This inventory is already shared with this tenancy' }, 409);
      }

      const now = new Date().toISOString();
      const currentVersion = inventory.ai_inventory_json?.version || 1;
      const shareResult = existingShare
        ? await admin.from('inventory_shares').update({
          revoked_at: null,
          revoked_by: null,
          shared_by: user.id,
          shared_at: now,
          shared_version: currentVersion,
          receipt_acknowledged_at: null,
          receipt_acknowledged_version: null,
          tenant_position: 'not_recorded',
          tenant_position_at: null,
          tenant_position_version: null,
        }).eq('id', existingShare.id).select().single()
        : await admin.from('inventory_shares').insert({
          inventory_id: inventory.id,
          tenancy_id: tenancy.id,
          shared_by: user.id,
          shared_at: now,
          shared_version: currentVersion,
        }).select().single();
      const { data: share, error: shareError } = shareResult;
      if (shareError) return json({ error: shareError.message }, 500);
      const { error: auditError } = await admin.from('inventory_audit_events').insert({
        inventory_id: inventory.id,
        tenancy_id: tenancy.id,
        actor_id: user.id,
        event_type: 'shared',
        event_data: { share_id: share.id, version: currentVersion, reactivated: Boolean(existingShare?.revoked_at) },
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
          eventKey: `inventory_shared:${share.id}:${occupant.user_id}:${share.shared_at}`,
          data: { inventory_id: inventory.id, tenancy_id: tenancy.id, share_id: share.id },
        });
      }
      return json({ share }, 201);
    }

    if (inventoryShareMatch && method === 'DELETE') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can unshare an inventory' }, 403);
      const tenancyId = new URL(request.url).searchParams.get('tenancy_id');
      if (!tenancyId) return json({ error: 'tenancy_id is required' }, 400);
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('id, property_id')
        .eq('id', inventoryShareMatch[1])
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory) return json({ error: 'Inventory not found' }, 404);
      const { data: property, error: propertyError } = await admin
        .from('properties')
        .select('landlord_id')
        .eq('id', inventory.property_id)
        .maybeSingle();
      if (propertyError) return json({ error: propertyError.message }, 500);
      if (!property || property.landlord_id !== user.id) return json({ error: 'Not authorized for this inventory' }, 403);
      const { data: share, error: shareError } = await admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, revoked_at')
        .eq('inventory_id', inventory.id)
        .eq('tenancy_id', tenancyId)
        .maybeSingle();
      if (shareError) return json({ error: shareError.message }, 500);
      if (!share) return json({ error: 'Inventory share not found' }, 404);
      if (share.revoked_at) return json({ share, unshared: true });
      const revokedAt = new Date().toISOString();
      const { data: updatedShare, error: updateError } = await admin
        .from('inventory_shares')
        .update({ revoked_at: revokedAt, revoked_by: user.id })
        .eq('id', share.id)
        .is('revoked_at', null)
        .select()
        .single();
      if (updateError) return json({ error: updateError.message }, 500);
      const { error: auditError } = await admin.from('inventory_audit_events').insert({
        inventory_id: inventory.id,
        tenancy_id: tenancyId,
        actor_id: user.id,
        event_type: 'unshared',
        event_data: { share_id: share.id, revoked_at: revokedAt },
      });
      if (auditError) return json({ error: auditError.message }, 500);
      return json({ share: updatedShare, unshared: true });
    }

    if (inventoryShareActionMatch && method === 'POST' && inventoryShareActionMatch[2] === 'comments') {
      if (!['tenant', 'landlord'].includes(profile?.role)) return json({ error: 'Tenant or landlord access required' }, 403);
      const body = await request.json();
      const commentBody = typeof body.body === 'string' ? body.body.trim() : '';
      const commentType = body.comment_type;
      if (!commentBody || commentBody.length > 5000) return json({ error: 'Comment must be 1-5000 characters' }, 400);
      if (!['comment', 'existing_defect', 'inaccuracy'].includes(commentType)) return json({ error: 'Invalid comment type' }, 400);
      const { data: shares, error: shareError } = await admin
        .from('inventory_shares')
        .select('id, inventory_id, tenancy_id, revoked_at')
        .eq('id', inventoryShareActionMatch[1])
        .maybeSingle();
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares) return json({ error: 'Inventory share not found' }, 404);
      if (shares.revoked_at) return json({ error: 'This inventory is no longer shared' }, 403);
      if (profile?.role === 'tenant') {
        const { data: occupant, error: occupantError } = await admin
          .from('tenancy_occupants')
          .select('id')
          .eq('user_id', user.id)
          .eq('tenancy_id', shares.tenancy_id)
          .maybeSingle();
        if (occupantError) return json({ error: occupantError.message }, 500);
        if (!occupant) return json({ error: 'Not authorized for this inventory share' }, 403);
        const { data: tenancy, error: tenancyError } = await admin
          .from('tenancies')
          .select('status,end_date')
          .eq('id', shares.tenancy_id)
          .maybeSingle();
        if (tenancyError) return json({ error: tenancyError.message }, 500);
        if (!tenancyIsActive(tenancy)) return json({ error: 'This tenancy is no longer active' }, 403);
      } else {
        const { data: inventory, error: inventoryError } = await admin
          .from('inventories')
          .select('property_id')
          .eq('id', shares.inventory_id)
          .maybeSingle();
        if (inventoryError) return json({ error: inventoryError.message }, 500);
        const { data: property, error: propertyError } = await admin
          .from('properties')
          .select('landlord_id')
          .eq('id', inventory?.property_id || '')
          .maybeSingle();
        if (propertyError) return json({ error: propertyError.message }, 500);
        if (property?.landlord_id !== user.id) return json({ error: 'Not authorized for this inventory share' }, 403);
      }
      const { data: inventory, error: inventoryError } = await admin
        .from('inventories')
        .select('ai_inventory_json, status')
        .eq('id', shares.inventory_id)
        .maybeSingle();
      if (inventoryError) return json({ error: inventoryError.message }, 500);
      if (!inventory || inventory.status === 'archived') return json({ error: 'Inventory is unavailable' }, 404);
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
        finding_snapshot: publicInventoryDocument(findingSnapshot),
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
        .select('id, inventory_id, tenancy_id, revoked_at')
        .eq('id', inventoryShareActionMatch[1])
        .maybeSingle();
      if (shareError) return json({ error: shareError.message }, 500);
      if (!shares) return json({ error: 'Inventory share not found' }, 404);
      if (shares.revoked_at) return json({ error: 'This inventory is no longer shared' }, 403);
      const { data: occupant, error: occupantError } = await admin
        .from('tenancy_occupants')
        .select('tenancy_id')
        .eq('user_id', user.id)
        .eq('tenancy_id', shares.tenancy_id)
        .maybeSingle();
      if (occupantError) return json({ error: occupantError.message }, 500);
      if (!occupant) return json({ error: 'Not authorized for this inventory share' }, 403);
      const { data: activeTenancy, error: activeTenancyError } = await admin
        .from('tenancies')
        .select('status,end_date,landlord_id')
        .eq('id', shares.tenancy_id)
        .maybeSingle();
      if (activeTenancyError) return json({ error: activeTenancyError.message }, 500);
      if (!tenancyIsActive(activeTenancy)) {
        return json({ error: 'This tenancy is no longer active' }, 403);
      }
      const { data: updatedShare, error: responseError } = await admin.rpc('record_inventory_response', {
        p_share_id: shares.id,
        p_actor_id: user.id,
        p_acknowledged: body.acknowledged === true,
        p_position: body.position ?? null,
      });
      if (responseError) {
        const status = responseError.code === 'P0001' ? 403 : 500;
        return json({ error: responseError.message }, status);
      }
      if (body.acknowledged === true) {
        await createNotification(admin, {
          userId: activeTenancy.landlord_id,
          type: 'inventory_acknowledged',
          message: 'A tenant acknowledged reviewing a shared inventory.',
          eventKey: `inventory_acknowledged:${shares.id}:${updatedShare.receipt_acknowledged_version}:${user.id}`,
          data: {
            inventory_id: shares.inventory_id,
            tenancy_id: shares.tenancy_id,
            share_id: shares.id,
            tenant_id: user.id,
            inventory_version: updatedShare.receipt_acknowledged_version,
            section: 'inventory',
          },
        });
      }
      return json({ share: updatedShare });
    }

    // ===== AI: GENERATE INVENTORY =====
    if (path === 'inventories/generate' && method === 'POST') {
      const body = await request.json();
      const { property_id, tenancy_id, photo_paths, room_id, communal_area_id, building_id } = body;
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create inventory drafts' }, 403);
      if (!property_id || !Array.isArray(photo_paths) || photo_paths.length === 0 || photo_paths.length > 20) {
        return json({ error: 'property_id and 1-20 photo_paths[] are required' }, 400);
      }
      if (typeof body.request_id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.request_id)) {
        return json({ error: 'A valid request_id is required to prevent duplicate creation' }, 400);
      }
      let association;
      let ownedPhotoPaths;
      try {
        association = await validateInventoryAssociation(admin, user.id, {
          propertyId: property_id,
          tenancyId: tenancy_id || null,
          roomId: room_id || null,
          communalAreaId: communal_area_id || null,
          buildingId: building_id || null,
        });
        ownedPhotoPaths = validateOwnedStorageReferences(user.id, 'property-evidence', photo_paths);
      } catch (error) {
        return json({ error: error.message }, error.message.includes('authorized') ? 403 : 400);
      }
      const { data: duplicate, error: duplicateError } = await admin.from('inventories')
        .select('*')
        .eq('created_by', user.id)
        .eq('request_id', body.request_id)
        .maybeSingle();
      if (duplicateError) return json({ error: duplicateError.message }, 500);
      if (duplicate) {
        const duplicateMatches = duplicate.property_id === association.property.id
          && duplicate.tenancy_id === (tenancy_id || null)
          && duplicate.room_id === (room_id || null)
          && duplicate.communal_area_id === (communal_area_id || null);
        return duplicateMatches
          ? json({ inventory: duplicate, duplicate: true })
          : json({ error: 'This request_id was already used for a different inventory' }, 409);
      }
      const photoDataUrls = await inventoryPhotoDataUrls(admin, ownedPhotoPaths);
      await ensureAiRunAllowed(admin, user, profile);
      const ai = {
        ...(await aiInventoryFromPhotos(photoDataUrls)),
        source: 'ai',
        review_status: 'draft',
        version: 1,
        review_history: [],
      };
      const documentError = validateInventoryDocument(ai);
      if (documentError) {
        console.error('AI inventory response failed validation', {
          reason: documentError,
          keys: Object.keys(ai),
          summaryType: typeof ai.summary,
          roomsIsArray: Array.isArray(ai.rooms),
        });
        return json({ error: `AI returned invalid inventory data: ${documentError}` }, 502);
      }
      const title = typeof body.title === 'string' && body.title.trim()
        ? body.title.trim()
        : `${association.property.name || association.property.address_line1} inventory`;
      if (title.length > 200) return json({ error: 'Inventory title must be 200 characters or fewer' }, 400);
      await chargeAiRun(admin, user, profile);
      const { data, error } = await admin
        .from('inventories')
        .insert({
          property_id: association.property.id,
          building_id: association.buildingId,
          tenancy_id: tenancy_id || null,
          room_id: room_id || null,
          communal_area_id: communal_area_id || null,
          created_by: user.id,
          updated_by: user.id,
          request_id: body.request_id,
          title,
          status: 'draft',
          photos_json: ownedPhotoPaths,
          ai_inventory_json: ai,
        })
        .select()
        .single();
      if (error?.code === '23505') {
        const { data: retried, error: retryError } = await admin.from('inventories')
          .select('*')
          .eq('created_by', user.id)
          .eq('request_id', body.request_id)
          .maybeSingle();
        if (retryError) return json({ error: retryError.message }, 500);
        if (retried && retried.property_id === association.property.id
          && retried.tenancy_id === (tenancy_id || null)
          && retried.room_id === (room_id || null)
          && retried.communal_area_id === (communal_area_id || null)) {
          return json({ inventory: retried, duplicate: true });
        }
        return json({ error: 'This request_id was already used for a different inventory' }, 409);
      }
      if (error) return json({ error: error.message }, 400);
      return json({ inventory: data }, 201);
    }

    if (inventoryMatch && method === 'PATCH') {
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can manage inventories' }, 403);
      const { data: existing, error: existingError } = await admin
        .from('inventories')
        .select('id, property_id, building_id, tenancy_id, room_id, communal_area_id, title, status, ai_inventory_json')
        .eq('id', inventoryMatch[1])
        .maybeSingle();
      if (existingError) return json({ error: existingError.message }, 500);
      if (!existing) return json({ error: 'Inventory not found' }, 404);
      try {
        await validateInventoryAssociation(admin, user.id, {
          propertyId: existing.property_id,
          tenancyId: existing.tenancy_id,
          roomId: existing.room_id,
          communalAreaId: existing.communal_area_id,
          buildingId: existing.building_id,
        }, true);
      } catch (error) {
        return json({ error: error.message }, error.message.includes('authorized') ? 403 : 400);
      }

      const body = await request.json();
      const draft = body.ai_inventory_json;
      const previous = existing.ai_inventory_json || {};
      const documentError = validateInventoryDocument(draft);
      if (documentError) return json({ error: documentError }, 400);
      if (body.base_version !== (previous.version || 1)) {
        return json({ error: 'Inventory changed since it was loaded. Reload before saving.' }, 409);
      }
      const nextStatus = body.status || 'reviewed';
      if (!['draft', 'reviewed', 'archived'].includes(nextStatus)) {
        return json({ error: 'Inventory status must be draft, reviewed, or archived' }, 400);
      }
      const revisionJson = {
        ...draft,
        review_history: [
          ...(Array.isArray(previous.review_history) ? previous.review_history : []),
          {
            version: previous.version || 1,
            saved_at: new Date().toISOString(),
            snapshot: {
              summary: previous.summary || '',
              rooms: previous.rooms || [],
            },
          },
        ],
      };
      const { data, error } = await admin.rpc('save_inventory_revision', {
        p_inventory_id: existing.id,
        p_actor_id: user.id,
        p_base_version: body.base_version,
        p_title: typeof body.title === 'string' ? body.title : existing.title,
        p_status: nextStatus,
        p_ai_inventory_json: revisionJson,
      });
      if (error) {
        const status = error.code === '40001' ? 409 : error.code === 'P0001' ? 403 : 500;
        return json({ error: error.message }, status);
      }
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
      if (profile?.role !== 'landlord') return json({ error: 'Only landlords can create tenancy agreements' }, 403);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies').select('*').eq('id', tenancy_id).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy) return json({ error: 'Tenancy not found' }, 404);
      if (tenancy.landlord_id !== user.id) return json({ error: 'Not authorized' }, 403);
      if (tenancy.status !== 'active' || (tenancy.end_date && tenancy.end_date < new Date().toISOString().slice(0, 10))) {
        return json({ error: 'Only an eligible active tenancy can receive a new agreement' }, 409);
      }

      const [
        { data: property, error: propertyError },
        { data: building, error: buildingError },
        { data: occupants, error: occupantsError },
        { data: assignments, error: assignmentsError },
        { data: landlord, error: landlordError },
      ] = await Promise.all([
        tenancy.property_id
          ? admin.from('properties').select('id,landlord_id,name,address_line1,address_line2,city,postcode,country,unit_name,building_id').eq('id', tenancy.property_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        tenancy.building_id
          ? admin.from('buildings').select('id,landlord_id,name,address_line1,address_line2,city,postcode,country').eq('id', tenancy.building_id).maybeSingle()
          : Promise.resolve({ data: null, error: null }),
        admin.from('tenancy_occupants').select('id,user_id,first_name,last_name,email,is_lead').eq('tenancy_id', tenancy.id).order('is_lead', { ascending: false }),
        admin.from('tenancy_room_assignments').select('room_id,ended_at,rooms(id,name,property_id)').eq('tenancy_id', tenancy.id),
        admin.from('profiles').select('id,name,email').eq('id', user.id).maybeSingle(),
      ]);
      const relationError = [propertyError, buildingError, occupantsError, assignmentsError, landlordError].find(Boolean);
      if (relationError) return json({ error: relationError.message }, 500);
      if (property && property.landlord_id !== user.id) return json({ error: 'Tenancy property relationship is inconsistent' }, 409);
      if (building && building.landlord_id !== user.id) return json({ error: 'Tenancy building relationship is inconsistent' }, 409);
      if (property?.building_id && tenancy.building_id && property.building_id !== tenancy.building_id) {
        return json({ error: 'Tenancy property relationship is inconsistent' }, 409);
      }

      let tenantOccupants = (occupants || []).map((occupant) => ({
        ...occupant,
        name: [occupant.first_name, occupant.last_name].filter(Boolean).join(' ').trim(),
      }));
      const occupantUserIds = [...new Set(tenantOccupants.map((occupant) => occupant.user_id).filter(Boolean))];
      if (occupantUserIds.length) {
        const { data: tenantProfiles, error: tenantProfilesError } = await admin.from('profiles').select('id,name,email,role').in('id', occupantUserIds);
        if (tenantProfilesError) return json({ error: tenantProfilesError.message }, 500);
        const tenantProfileMap = new Map((tenantProfiles || []).map((row) => [row.id, row]));
        tenantOccupants = tenantOccupants.map((occupant) => ({
          ...occupant,
          name: tenantProfileMap.get(occupant.user_id)?.name || occupant.name || occupant.email,
        }));
      }
      const rooms = (assignments || [])
        .filter((assignment) => assignment.ended_at == null && assignment.rooms)
        .filter((assignment) => !tenancy.property_id || assignment.rooms.property_id === tenancy.property_id)
        .map((assignment) => assignment.rooms);
      const additionalClauses = typeof extra_details === 'string' ? extra_details.trim().slice(0, 10000) : '';
      const draftText = buildAgreementTemplate({
        tenancy,
        landlord: landlord || {},
        occupants: tenantOccupants,
        property: property || {},
        building: building || {},
        rooms,
        additionalClauses,
      });

      const now = new Date().toISOString();
      const { data: contractData, error: contractError } = await admin.from('contracts').insert({
        tenancy_id,
        raw_text: draftText,
        draft_text: draftText,
        status: 'draft',
        version: 1,
        updated_at: now,
      }).select().single();
      if (contractError) return json({ error: contractError.message }, 400);
      await admin.from('contract_audit_events').insert({
        contract_id: contractData.id,
        actor_id: user.id,
        event_type: 'draft_created',
        event_data: { version: contractData.version, template: 'residential-tenancy-v1' },
      });
      return json({ contract: contractData });
    }

    if (path === 'contracts' && method === 'GET') {
      let query = admin.from('contracts').select('*').order('created_at', { ascending: false });
      let tenantAccessibleTenancyIds = [];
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
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        const { data: occupancy, error: occupancyError } = await admin
          .from('tenancy_occupants')
          .select('tenancy_id')
          .eq('user_id', user.id);
        if (occupancyError) return json({ error: occupancyError.message }, 500);
        const { data: directlyLinkedTenancies, error: directTenancyError } = await admin
          .from('tenancies')
          .select('id')
          .eq('tenant_id', user.id);
        if (directTenancyError) return json({ error: directTenancyError.message }, 500);
        const tenancyIds = [...new Set([
          ...(occupancy || []).map((item) => item.tenancy_id),
          ...(directlyLinkedTenancies || []).map((item) => item.id),
        ].filter(Boolean))];
        if (!tenancyIds.length) {
          if (requestedTenancyId) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
          return json({ contracts: [] });
        }
        if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) {
          return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        }
        const { data: tenancies, error: tenanciesError } = await admin
          .from('tenancies')
          .select('id,status,end_date,tenant_id')
          .in('id', tenancyIds);
        if (tenanciesError) return json({ error: tenanciesError.message }, 500);
        if (requestedTenancyId) {
          if (!(tenancies || []).some((tenancy) => tenancy.id === requestedTenancyId
            && (tenancy.tenant_id === user.id || (occupancy || []).some((item) => item.tenancy_id === requestedTenancyId)))) {
            return json({ error: 'Tenancy not found or not linked to this account' }, 404);
          }
          tenantAccessibleTenancyIds = [requestedTenancyId];
        }
        const allowedTenancyIds = requestedTenancyId ? tenantAccessibleTenancyIds : tenancyIds;
        if (!allowedTenancyIds.length) return json({ contracts: [] });
        if (!requestedTenancyId) tenantAccessibleTenancyIds = tenancyIds;
        query = query.in('tenancy_id', allowedTenancyIds);
      }
      const { data, error } = await query;
      if (error) return json({ error: error.message }, 500);
      const visibleContracts = profile?.role === 'tenant'
        ? (data || []).filter((contract) => !['draft', 'landlord_review'].includes(contract.status) && contract.issued_content)
        : (data || []);
      const visibleContractIds = visibleContracts.map((contract) => contract.id);
      const [{ data: tenancies, error: contractTenancyError }, { data: signatures, error: signaturesError },
        { data: versions, error: versionsError }, { data: auditEvents, error: auditError }] = await Promise.all([
        visibleContracts.length
          ? admin.from('tenancies').select('id,landlord_id,tenant_id').in('id', [...new Set(visibleContracts.map((contract) => contract.tenancy_id))])
          : Promise.resolve({ data: [], error: null }),
        visibleContractIds.length
          ? admin.from('contract_signatures').select('id,contract_id,version,signer_id,signer_role,signature_name,signature_consent,status,signed_at,declined_at,decline_reason,created_at').in('contract_id', visibleContractIds).order('created_at', { ascending: true })
          : Promise.resolve({ data: [], error: null }),
        visibleContractIds.length
          ? admin.from('contract_versions').select('id,contract_id,version,draft_text,raw_text,issued_text,issued_at,issued_by,changed_by,change_reason,created_at').in('contract_id', visibleContractIds).order('version', { ascending: false })
          : Promise.resolve({ data: [], error: null }),
        visibleContractIds.length
          ? admin.from('contract_audit_events').select('id,contract_id,actor_id,event_type,event_data,created_at').in('contract_id', visibleContractIds).order('created_at', { ascending: false })
          : Promise.resolve({ data: [], error: null }),
      ]);
      const historyError = [contractTenancyError, signaturesError, versionsError, auditError].find(Boolean);
      if (historyError) return json({ error: historyError.message }, 500);
      const tenancyMap = new Map((tenancies || []).map((tenancy) => [tenancy.id, tenancy]));
      const contracts = await Promise.all(visibleContracts.map(async (contract) => {
        const tenancy = tenancyMap.get(contract.tenancy_id);
        const allowedOwners = [
          tenancy?.landlord_id,
          tenancy?.tenant_id,
          ...(profile?.role === 'tenant' && tenantAccessibleTenancyIds.includes(contract.tenancy_id) ? [user.id] : []),
        ].filter(Boolean);
        return {
          ...contract,
          signed_file_url: contract.signed_file_path
            ? await createAuthorizedStorageUrl(admin, 'contracts', contract.signed_file_path, 300, allowedOwners)
            : null,
          signatures: (signatures || []).filter((signature) => signature.contract_id === contract.id),
          versions: (versions || []).filter((version) => version.contract_id === contract.id
            && (profile?.role === 'landlord' || version.issued_text != null)),
          audit_events: (auditEvents || []).filter((event) => event.contract_id === contract.id
            && (profile?.role === 'landlord' || event.event_type !== 'draft_edited')),
        };
      }));
      return json({ contracts });
    }

    const contractMatch = path.match(/^contracts\/([^/]+)$/);
    if (contractMatch && method === 'PATCH') {
      const contractId = contractMatch[1];
      const body = await request.json();
      const { data: contract, error: contractError } = await admin.from('contracts')
        .select('*').eq('id', contractId).maybeSingle();
      if (contractError) return json({ error: contractError.message }, 500);
      if (!contract) return json({ error: 'Agreement not found' }, 404);
      const { data: tenancy, error: tenancyError } = await admin.from('tenancies')
        .select('id,landlord_id,tenant_id,status,end_date,property_id,building_id')
        .eq('id', contract.tenancy_id).maybeSingle();
      if (tenancyError) return json({ error: tenancyError.message }, 500);
      if (!tenancy) return json({ error: 'Tenancy not found' }, 404);

      const isLandlord = profile?.role === 'landlord' && tenancy.landlord_id === user.id;
      const { data: occupant, error: occupantError } = profile?.role === 'tenant'
        ? await admin.from('tenancy_occupants').select('id').eq('tenancy_id', tenancy.id).eq('user_id', user.id).maybeSingle()
        : { data: null, error: null };
      if (occupantError) return json({ error: occupantError.message }, 500);
      const isTenant = profile?.role === 'tenant' && (tenancy.tenant_id === user.id || Boolean(occupant));
      if (!isLandlord && !isTenant) return json({ error: 'Not authorized for this agreement' }, 403);

      async function runAgreementRpc(name, args) {
        const { data, error } = await admin.rpc(name, args);
        if (error) {
          const status = error.code === '42501' ? 403
            : error.code === 'P0002' ? 404
              : ['P0001', '23505', '55000'].includes(error.code) ? 409
                : error.code === '22023' ? 400 : 500;
          return { result: null, response: json({ error: error.message }, status) };
        }
        return { result: data, response: null };
      }

      async function tenancyParticipantIds() {
        const { data: occupants, error } = await admin.from('tenancy_occupants')
          .select('user_id').eq('tenancy_id', tenancy.id).not('user_id', 'is', null);
        if (error) throw new Error(error.message);
        return [...new Set([tenancy.tenant_id, ...(occupants || []).map((row) => row.user_id)].filter(Boolean))];
      }

      if (body.draft_text !== undefined && isLandlord && !body.action) {
        const saved = await runAgreementRpc('save_agreement_draft', {
          p_contract_id: contractId,
          p_actor_id: user.id,
          p_draft_text: body.draft_text,
          p_change_reason: body.change_reason || 'Landlord draft revision',
          p_status: body.status === 'landlord_review' ? 'landlord_review' : 'draft',
        });
        if (saved.response) return saved.response;
        return json({ contract: saved.result });
      }

      if (body.action === 'issue' && isLandlord) {
        const issued = await runAgreementRpc('issue_agreement', {
          p_contract_id: contractId,
          p_actor_id: user.id,
        });
        if (issued.response) return issued.response;
        const recipientIds = await tenancyParticipantIds();
        await Promise.all(recipientIds.map((recipientId) => createNotification(admin, {
          userId: recipientId,
          type: 'agreement_issued',
          message: 'A tenancy agreement is ready for your review and signature.',
          eventKey: `agreement_issued:${contractId}:${issued.result.version}:${recipientId}`,
          data: { contract_id: contractId, tenancy_id: tenancy.id, section: 'agreement' },
        })));
        return json({ contract: issued.result });
      }

      if ((body.action === 'tenant_sign' || body.action === 'tenant_decline') && isTenant) {
        const response = await runAgreementRpc('respond_to_agreement', {
          p_contract_id: contractId,
          p_actor_id: user.id,
          p_action: body.action === 'tenant_sign' ? 'sign' : 'decline',
          p_signature_name: body.signature_name || null,
          p_signature_consent: body.signature_consent === true,
          p_decline_reason: body.decline_reason || null,
        });
        if (response.response) return response.response;
        const type = body.action === 'tenant_sign' ? 'agreement_tenant_signed' : 'agreement_declined';
        const message = body.action === 'tenant_sign'
          ? (response.result.status === 'tenant_signed'
            ? 'All required tenants have signed the tenancy agreement; it is awaiting landlord countersignature.'
            : 'A tenant has signed the tenancy agreement.')
          : 'A tenant has declined the tenancy agreement.';
        await createNotification(admin, {
          userId: tenancy.landlord_id,
          type,
          message,
          eventKey: `${type}:${contractId}:${response.result.version}:${user.id}`,
          data: { contract_id: contractId, tenancy_id: tenancy.id, section: 'agreement' },
        });
        return json({ contract: response.result });
      }

      if (body.action === 'landlord_countersign' && isLandlord) {
        if (contract.status !== 'tenant_signed') {
          return json({ error: 'All eligible tenants must sign before landlord countersigning' }, 409);
        }
        if (!contract.issued_content?.text) return json({ error: 'Issued agreement content is unavailable' }, 409);
        const { data: signatures, error: signaturesError } = await admin.from('contract_signatures')
          .select('signer_id,signer_role,signature_name,signature_consent,status,signed_at,declined_at,decline_reason')
          .eq('contract_id', contractId).eq('version', contract.version).order('created_at', { ascending: true });
        if (signaturesError) return json({ error: signaturesError.message }, 500);
        const tenantSignatures = (signatures || []).filter((signature) => signature.signer_role === 'tenant');
        if (!tenantSignatures.length || tenantSignatures.some((signature) => signature.status !== 'signed')) {
          return json({ error: 'All eligible tenants must sign before landlord countersigning' }, 409);
        }
        const signerIds = [...new Set((signatures || []).map((signature) => signature.signer_id).filter(Boolean))];
        const { data: signerProfiles, error: signerProfilesError } = signerIds.length
          ? await admin.from('profiles').select('id,name,email').in('id', signerIds)
          : { data: [], error: null };
        if (signerProfilesError) return json({ error: signerProfilesError.message }, 500);
        const signerProfileMap = new Map((signerProfiles || []).map((row) => [row.id, row]));
        const pdfSignatures = (signatures || []).map((signature) => ({
          ...signature,
          signer_name: signerProfileMap.get(signature.signer_id)?.name || signerProfileMap.get(signature.signer_id)?.email || null,
        }));
        const landlord = signerProfileMap.get(user.id);
        const landlordSignatureName = String(body.signature_name || '').trim();
        const countersignedAt = new Date().toISOString();
        const signedPdf = await createAgreementPdfBuffer({
          contract: {
            ...contract,
            status: 'countersigned',
            landlord_countersigned_at: countersignedAt,
            landlord_signature_name: landlordSignatureName,
            landlord_signature_consent: true,
          },
          tenancy,
          landlordName: landlord?.name || landlord?.email || user.email,
          signatures: [
            ...pdfSignatures,
            {
              signer_id: user.id,
              signer_role: 'landlord',
              signature_name: landlordSignatureName,
              signature_consent: true,
              status: 'signed',
              signed_at: countersignedAt,
            },
          ],
        });
        const signedPath = `${user.id}/${contractId}/v${contract.version}-countersigned.pdf`;
        const { error: uploadError } = await admin.storage.from('contracts').upload(signedPath, signedPdf, {
          contentType: 'application/pdf',
          upsert: false,
        });
        if (uploadError) return json({ error: `Countersigned PDF could not be stored: ${uploadError.message}` }, 500);
        const countersigned = await runAgreementRpc('countersign_agreement', {
          p_contract_id: contractId,
          p_actor_id: user.id,
          p_signature_name: body.signature_name || '',
          p_signature_consent: body.signature_consent === true,
          p_signed_file_path: signedPath,
        });
        if (countersigned.response) {
          await admin.storage.from('contracts').remove([signedPath]);
          return countersigned.response;
        }
        const recipientIds = await tenancyParticipantIds();
        await Promise.all(recipientIds.map((recipientId) => Promise.all([
          createNotification(admin, {
            userId: recipientId,
            type: 'agreement_countersigned',
            message: 'The landlord has countersigned the tenancy agreement.',
            eventKey: `agreement_countersigned:${contractId}:${contract.version}:${recipientId}`,
            data: { contract_id: contractId, tenancy_id: tenancy.id, section: 'agreement' },
          }),
          createNotification(admin, {
            userId: recipientId,
            type: 'agreement_completed',
            message: 'The tenancy agreement is complete and available to download.',
            eventKey: `agreement_completed:${contractId}:${contract.version}:${recipientId}`,
            data: { contract_id: contractId, tenancy_id: tenancy.id, section: 'agreement' },
          }),
        ])));
        return json({ contract: countersigned.result });
      }

      if (body.action === 'revise' && isLandlord) {
        const revised = await runAgreementRpc('revise_agreement', {
          p_contract_id: contractId,
          p_actor_id: user.id,
          p_draft_text: body.draft_text || null,
        });
        if (revised.response) return revised.response;
        return json({ contract: revised.result });
      }

      if (body.action === 'cancel' && isLandlord) {
        if (['countersigned', 'cancelled', 'superseded'].includes(contract.status)) {
          return json({ error: 'This agreement cannot be cancelled from its current status' }, 409);
        }
        const { data: cancelled, error: cancelError } = await admin.from('contracts')
          .update({ status: 'cancelled', updated_at: new Date().toISOString() })
          .eq('id', contractId).in('status', ['draft', 'landlord_review', 'issued', 'partially_signed', 'tenant_signed'])
          .select().maybeSingle();
        if (cancelError) return json({ error: cancelError.message }, 500);
        if (!cancelled) return json({ error: 'Agreement status changed; reload and try again' }, 409);
        const { error: auditError } = await admin.from('contract_audit_events').insert({
          contract_id: contractId, actor_id: user.id, event_type: 'cancelled',
          event_data: { from_status: contract.status, version: contract.version },
        });
        if (auditError) return json({ error: auditError.message }, 500);
        return json({ contract: cancelled });
      }

      return json({ error: 'Unsupported agreement action' }, 400);
    }

    const legacyContractMatch = path.match(/^contracts\/([^/]+)$/);
    if (legacyContractMatch && method === 'PATCH') {
      const contractId = legacyContractMatch[1];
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
        const requestedTenancyId = new URL(request.url).searchParams.get('tenancy_id');
        if (requestedTenancyId && !tenancyIds.includes(requestedTenancyId)) return json({ error: 'Tenancy not found or not linked to this account' }, 404);
        const { data: activeTenancies } = await admin
          .from('tenancies')
          .select('id,status,end_date')
          .in('id', tenancyIds);
        const activeTenancyIds = (activeTenancies || [])
          .filter(tenancyIsActive)
          .map((tenancy) => tenancy.id)
          .filter((id) => !requestedTenancyId || id === requestedTenancyId);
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
