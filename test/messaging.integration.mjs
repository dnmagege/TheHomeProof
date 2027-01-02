import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import nextEnv from '@next/env';
import { createClient } from '@supabase/supabase-js';

nextEnv.loadEnvConfig(process.cwd());

const enabled = process.env.RUN_MESSAGING_INTEGRATION === '1';

test('private messaging isolates tenancy conversations, notifications, reads, activation, and realtime', {
  skip: !enabled,
}, async (t) => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  assert.ok(supabaseUrl && anonKey && serviceKey, 'Supabase integration configuration is required');

  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const auth = createClient(supabaseUrl, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const suffix = `messages-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const password = `${randomBytes(18).toString('base64url')}!A1`;
  const userIds = [];
  const propertyIds = [];
  const tenancyIds = [];
  const messageIds = [];
  const channels = [];
  let devServer = null;
  const port = process.env.MESSAGING_TEST_PORT || '3017';
  const apiBase = process.env.MESSAGING_TEST_BASE_URL || `http://127.0.0.1:${port}/api`;

  async function startServer() {
    if (process.env.MESSAGING_TEST_BASE_URL) return;
    const nextBin = path.join(process.cwd(), 'node_modules', 'next', 'dist', 'bin', 'next');
    devServer = spawn(process.execPath, [nextBin, 'dev', '--hostname', '127.0.0.1', '--port', port], {
      cwd: process.cwd(),
      env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=2048' },
      stdio: 'ignore',
    });
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      if (devServer.exitCode !== null) throw new Error(`Next dev server exited with ${devServer.exitCode}`);
      try {
        if ((await fetch(`${apiBase}/`)).ok) return;
      } catch {
        await delay(500);
      }
    }
    throw new Error('Messaging integration API did not become ready');
  }

  async function createAccount(label, role) {
    const email = `${suffix}-${label}@example.com`;
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { name: label },
    });
    assert.ifError(error);
    userIds.push(data.user.id);
    const { error: profileError } = await admin.from('profiles').upsert({
      id: data.user.id,
      email,
      name: label,
      role,
    }, { onConflict: 'id' });
    assert.ifError(profileError);
    const { error: roleError } = await admin.from('profile_roles').upsert({
      user_id: data.user.id,
      role,
    }, { onConflict: 'user_id,role', ignoreDuplicates: true });
    assert.ifError(roleError);
    const { error: settingsError } = await admin.from('user_settings').upsert({
      user_id: data.user.id,
      in_app_notifications: true,
      email_notifications: false,
    }, { onConflict: 'user_id' });
    assert.ifError(settingsError);
    const { data: login, error: loginError } = await auth.auth.signInWithPassword({ email, password });
    assert.ifError(loginError);
    return {
      id: data.user.id,
      email,
      session: login.session,
      client: createClient(supabaseUrl, anonKey, {
        auth: { persistSession: false, autoRefreshToken: false },
        global: { headers: { Authorization: `Bearer ${login.session.access_token}` } },
      }),
    };
  }

  async function callApi(account, route, method = 'GET', body) {
    let response;
    try {
      response = await fetch(`${apiBase}/${route}`, {
        method,
        headers: {
          authorization: `Bearer ${account.session.access_token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(45000),
      });
    } catch (error) {
      throw new Error(`Messaging API ${method} ${route} failed: ${error.message}`);
    }
    return { response, body: await response.json() };
  }

  async function createProperty(landlord, label) {
    const { data, error } = await admin.from('properties').insert({
      landlord_id: landlord.id,
      name: `${suffix} ${label}`,
      address_line1: `${suffix} ${label}`,
      country: 'GB',
    }).select('id').single();
    assert.ifError(error);
    propertyIds.push(data.id);
    return data.id;
  }

  async function createTenancy(landlord, tenantAccounts, propertyId, status = 'active') {
    const { data, error } = await admin.from('tenancies').insert({
      property_id: propertyId,
      landlord_id: landlord.id,
      tenant_id: status === 'draft' ? null : tenantAccounts[0].id,
      start_date: status === 'ended' ? '2020-01-01' : '2026-01-01',
      end_date: status === 'ended' ? '2021-01-01' : null,
      rent_amount: 900,
      rent_frequency: 'monthly',
      scope: 'standalone',
      status,
      ...(status === 'draft' ? {
        draft_occupants: tenantAccounts.map((tenant, index) => ({
          first_name: tenant.email.split('@')[0],
          last_name: 'Tenant',
          email: tenant.email,
          is_lead: index === 0,
        })),
      } : {}),
    }).select('id').single();
    assert.ifError(error);
    tenancyIds.push(data.id);
    if (status !== 'draft') {
      for (let index = 0; index < tenantAccounts.length; index += 1) {
        const tenant = tenantAccounts[index];
        const { error: occupantError } = await admin.from('tenancy_occupants').insert({
          tenancy_id: data.id,
          user_id: tenant.id,
          first_name: tenant.email.split('@')[0],
          last_name: 'Tenant',
          email: tenant.email,
          is_lead: index === 0,
        });
        assert.ifError(occupantError);
      }
    }
    return data.id;
  }

  t.after(async () => {
    const errors = [];
    for (const subscription of channels) await subscription.client.removeChannel(subscription.channel);
    if (messageIds.length) {
      const { error } = await admin.from('messages').delete().in('id', messageIds);
      if (error) errors.push(`messages: ${error.message}`);
    }
    if (userIds.length) {
      const { error } = await admin.from('notifications').delete().in('user_id', userIds);
      if (error) errors.push(`notifications: ${error.message}`);
    }
    for (const tenancyId of tenancyIds) {
      const { error: invitationError } = await admin.from('tenancy_invitations').delete().eq('tenancy_id', tenancyId);
      if (invitationError) errors.push(`invitations: ${invitationError.message}`);
      const { error: occupantError } = await admin.from('tenancy_occupants').delete().eq('tenancy_id', tenancyId);
      if (occupantError) errors.push(`occupants: ${occupantError.message}`);
      const { error } = await admin.from('tenancies').delete().eq('id', tenancyId);
      if (error) errors.push(`tenancy: ${error.message}`);
    }
    for (const propertyId of propertyIds) {
      const { error } = await admin.from('properties').delete().eq('id', propertyId);
      if (error) errors.push(`property: ${error.message}`);
    }
    for (const userId of userIds) {
      const { error: settingsError } = await admin.from('user_settings').delete().eq('user_id', userId);
      if (settingsError) errors.push(`settings: ${settingsError.message}`);
      const { error: roleError } = await admin.from('profile_roles').delete().eq('user_id', userId);
      if (roleError) errors.push(`roles: ${roleError.message}`);
      const { error } = await admin.auth.admin.deleteUser(userId);
      if (error) errors.push(`account: ${error.message}`);
    }
    if (devServer && devServer.exitCode === null) devServer.kill('SIGTERM');
    assert.deepEqual(errors, [], `Messaging integration cleanup failed: ${errors.join('; ')}`);
  });

  await startServer();

  const landlordOne = await createAccount('landlord-one', 'landlord');
  const landlordTwo = await createAccount('landlord-two', 'landlord');
  const tenantOne = await createAccount('tenant-one', 'tenant');
  const tenantTwo = await createAccount('tenant-two', 'tenant');
  const coTenant = await createAccount('co-tenant', 'tenant');
  const propertyOne = await createProperty(landlordOne, 'property-one');
  const propertyTwo = await createProperty(landlordTwo, 'property-two');
  const firstTenancy = await createTenancy(landlordOne, [tenantOne, coTenant], propertyOne);
  const secondTenancy = await createTenancy(landlordTwo, [tenantOne], propertyTwo);
  const historicalTenancy = await createTenancy(landlordTwo, [tenantTwo], propertyTwo, 'ended');
  const draftProperty = await createProperty(landlordOne, 'draft-property');
  const draftTenancy = await createTenancy(landlordOne, [tenantOne], draftProperty, 'draft');

  const initialTenantConversations = await callApi(tenantOne, 'messages/conversations');
  assert.equal(initialTenantConversations.response.status, 200);
  assert.deepEqual(new Set(initialTenantConversations.body.conversations.map((item) => item.tenancy_id)), new Set([firstTenancy, secondTenancy]));
  assert.ok(initialTenantConversations.body.conversations.every((item) => item.tenancy_id !== draftTenancy));
  const initialLandlordConversations = await callApi(landlordOne, 'messages/conversations');
  assert.equal(initialLandlordConversations.response.status, 200);
  assert.equal(initialLandlordConversations.body.conversations.filter((item) => item.tenancy_id === firstTenancy).length, 2);
  assert.ok(initialLandlordConversations.body.conversations.every((item) => item.tenancy_id !== draftTenancy));
  const draftRead = await callApi(tenantOne, `messages?tenancy_id=${draftTenancy}&participant_id=${tenantOne.id}`);
  assert.equal(draftRead.response.status, 403);
  const draftSend = await callApi(tenantOne, 'messages', 'POST', {
    tenancy_id: draftTenancy,
    content: 'Draft tenancy should not open messaging',
  });
  assert.equal(draftSend.response.status, 403);
  const historyConversations = await callApi(tenantTwo, 'messages/conversations');
  assert.ok(historyConversations.body.conversations.some((item) => item.tenancy_id === historicalTenancy));

  const tenantMessage = await callApi(tenantOne, 'messages', 'POST', {
    tenancy_id: firstTenancy,
    content: 'Message for landlord one',
  });
  assert.equal(tenantMessage.response.status, 201, JSON.stringify(tenantMessage.body));
  messageIds.push(tenantMessage.body.message.id);
  const tenantUnread = await callApi(landlordOne, 'messages/conversations');
  const firstTenantThread = tenantUnread.body.conversations.find((item) =>
    item.tenancy_id === firstTenancy && item.participant_id === tenantOne.id);
  assert.equal(firstTenantThread.unread_count, 1);
  assert.equal(firstTenantThread.latest_message.content, 'Message for landlord one');

  const landlordMessage = await callApi(landlordOne, 'messages', 'POST', {
    tenancy_id: firstTenancy,
    recipient_id: coTenant.id,
    content: 'Private thread for co-tenant',
  });
  assert.equal(landlordMessage.response.status, 201, JSON.stringify(landlordMessage.body));
  messageIds.push(landlordMessage.body.message.id);
  const tenantOneThread = await callApi(tenantOne, `messages?tenancy_id=${firstTenancy}&participant_id=${tenantOne.id}`);
  assert.equal(tenantOneThread.response.status, 200);
  assert.deepEqual(tenantOneThread.body.messages.map((item) => item.id), [tenantMessage.body.message.id]);
  const coTenantThread = await callApi(coTenant, `messages?tenancy_id=${firstTenancy}&participant_id=${coTenant.id}`);
  assert.deepEqual(coTenantThread.body.messages.map((item) => item.id), [landlordMessage.body.message.id]);
  const unreadBeforeLandlordRead = await callApi(landlordOne, 'messages/conversations');
  assert.equal(unreadBeforeLandlordRead.body.conversations.find((item) =>
    item.tenancy_id === firstTenancy && item.participant_id === tenantOne.id).unread_count, 1);
  const landlordThread = await callApi(landlordOne, `messages?tenancy_id=${firstTenancy}&participant_id=${tenantOne.id}`);
  assert.equal(landlordThread.response.status, 200);
  const readConversation = await callApi(landlordOne, 'messages/conversations');
  assert.equal(readConversation.body.conversations.find((item) =>
    item.tenancy_id === firstTenancy && item.participant_id === tenantOne.id).unread_count, 0);

  const tenantTwoMessage = await callApi(tenantTwo, 'messages', 'POST', {
    tenancy_id: historicalTenancy,
    content: 'Message for historical tenancy',
  });
  assert.equal(tenantTwoMessage.response.status, 201, JSON.stringify(tenantTwoMessage.body));
  messageIds.push(tenantTwoMessage.body.message.id);
  const directTenantRead = await tenantOne.client.from('messages').select('id,tenancy_id');
  assert.ifError(directTenantRead.error);
  assert.ok(directTenantRead.data.every((item) => item.tenancy_id !== historicalTenancy));
  const crossTenantThread = await callApi(tenantTwo, `messages?tenancy_id=${firstTenancy}&participant_id=${tenantTwo.id}`);
  assert.equal(crossTenantThread.response.status, 403);
  const crossLandlordSend = await callApi(landlordOne, 'messages', 'POST', {
    tenancy_id: secondTenancy,
    recipient_id: tenantOne.id,
    content: 'Wrong landlord tenancy',
  });
  assert.equal(crossLandlordSend.response.status, 403);
  const coTenantDirectRead = await coTenant.client.from('messages').select('id').eq('id', tenantMessage.body.message.id);
  assert.ifError(coTenantDirectRead.error);
  assert.deepEqual(coTenantDirectRead.data, []);
  const directInsert = await tenantOne.client.from('messages').insert({
    tenancy_id: firstTenancy,
    property_id: propertyOne,
    sender_id: tenantOne.id,
    recipient_id: landlordOne.id,
    content: 'Direct writes are API-only',
  });
  assert.ok(directInsert.error);
  const landlordNotifications = await admin.from('notifications').select('id,event_key')
    .eq('user_id', landlordOne.id).eq('event_key', `message_received:${tenantMessage.body.message.id}`);
  assert.ifError(landlordNotifications.error);
  assert.equal(landlordNotifications.data.length, 1);
  const foreignNotificationRead = await tenantOne.client.from('notifications').select('id')
    .eq('id', landlordNotifications.data[0].id);
  assert.ifError(foreignNotificationRead.error);
  assert.deepEqual(foreignNotificationRead.data, []);
  const foreignNotificationInsert = await tenantOne.client.from('notifications').insert({
    user_id: landlordOne.id,
    type: 'message_received',
    message: 'Should not be able to notify another account',
  });
  assert.ok(foreignNotificationInsert.error);

  const draftActivation = await callApi(landlordOne, `tenancies/${draftTenancy}/activate`, 'POST', {});
  assert.equal(draftActivation.response.status, 200, JSON.stringify(draftActivation.body));
  assert.equal(draftActivation.body.invitations.length, 1);
  const token = new URL(draftActivation.body.invitations[0].invite_link, 'https://example.test').searchParams.get('inviteToken');
  const activatedBeforeAcceptance = await callApi(tenantOne, 'messages/conversations');
  assert.ok(activatedBeforeAcceptance.body.conversations.every((item) => item.tenancy_id !== draftTenancy));
  const invitationAcceptance = await callApi(tenantOne, 'invitations/accept', 'POST', { token });
  assert.equal(invitationAcceptance.response.status, 200, JSON.stringify(invitationAcceptance.body));
  const activatedConversations = await callApi(tenantOne, 'messages/conversations');
  assert.ok(activatedConversations.body.conversations.some((item) => item.tenancy_id === draftTenancy));

  await tenantOne.client.realtime.setAuth(tenantOne.session.access_token);
  let rejectRealtime;
  let resolveSubscription;
  let rejectSubscription;
  let realtimeStatus = 'starting';
  const realtimeEvent = new Promise((resolve, reject) => {
    rejectRealtime = reject;
    const timeout = setTimeout(() => reject(new Error(`Timed out waiting for realtime message event (status: ${realtimeStatus})`)), 20000);
    const channel = tenantOne.client.channel(`messaging-test-${randomUUID()}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'messages',
        filter: `tenancy_id=eq.${firstTenancy}`,
      }, (payload) => {
        clearTimeout(timeout);
        resolve(payload);
      })
      .subscribe((status) => {
        realtimeStatus = status;
        if (status === 'SUBSCRIBED') resolveSubscription();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          clearTimeout(timeout);
          const error = new Error(`Realtime subscription failed: ${status}`);
          rejectSubscription(error);
          rejectRealtime(error);
        }
      });
    channels.push({ client: tenantOne.client, channel });
  });
  const subscriptionReady = new Promise((resolve, reject) => {
    resolveSubscription = resolve;
    rejectSubscription = reject;
    const timer = setTimeout(() => reject(new Error('Realtime subscription did not become ready')), 10000);
    const ready = resolveSubscription;
    resolveSubscription = () => {
      clearTimeout(timer);
      ready();
    };
  });
  await subscriptionReady;
  const realtimeMessage = await callApi(landlordOne, 'messages', 'POST', {
    tenancy_id: firstTenancy,
    recipient_id: tenantOne.id,
    content: 'Realtime delivery check',
  });
  assert.equal(realtimeMessage.response.status, 201);
  messageIds.push(realtimeMessage.body.message.id);
  const directRealtimeMessageRead = await tenantOne.client.from('messages').select('id')
    .eq('id', realtimeMessage.body.message.id);
  assert.ifError(directRealtimeMessageRead.error);
  assert.equal(directRealtimeMessageRead.data.length, 1);
  const event = await realtimeEvent;
  assert.equal(event.new.id, realtimeMessage.body.message.id);
});
