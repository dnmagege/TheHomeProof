'use client';

import Link from 'next/link';
import { useEffect, useState, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { getSupabaseClient } from '@/lib/supabaseClient';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SiteHeader } from '@/components/site/Header';
import { SiteFooter } from '@/components/site/Footer';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { toast } from 'sonner';
import {
  DOCUMENT_CATEGORIES,
  MAX_DOCUMENT_SIZE_ERROR,
  MAX_DOCUMENT_SIZE_BYTES,
  sanitizeOriginalFilename,
  validateDocumentUpload,
} from '@/lib/documentVault.mjs';
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/sheet';
import { Building2, Sparkles, FileText, Camera, Wrench, ShieldCheck, LogOut, Plus, Loader2, ArrowRight, CheckCircle2, AlertTriangle, ScanSearch, Home, ChevronLeft, Upload, Send, Trash2, Calendar, Mail, TrendingUp, Bot, MessageSquare, Menu, X, Copy, Bell } from 'lucide-react';
import { t, detectLocale, saveLocale, formatCurrency } from '@/lib/i18n';
import { useLocaleState, ThemeToggle, SettingsDialog, AIRentEstimator, AICoPilot, AIDisputeBuilder, PrintInventoryButton } from '@/lib/features';
import { getPromotionConfig } from '@/lib/promotion';
import { getPropertyEntitlement } from '@/lib/propertyEntitlements';
import { buildPropertyHierarchy, hasDuplicateUnitLabel } from '@/lib/propertyHierarchy.mjs';
import { selectTenantTenancy, summarizeLandlordPortfolio } from '@/lib/dashboardData.mjs';

const supabase = getSupabaseClient();
const invitationAcceptanceRequests = new Map();

// Hook to fetch user's current subscription plan
function useUserPlan() {
  const [plan, setPlan] = useState('free');
  useEffect(() => {
    (async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session) return;
        const res = await fetch('/api/user/plan', {
          headers: { Authorization: `Bearer ${session.access_token}` },
        });
        const { plan: userPlan } = await res.json();
        if (userPlan) setPlan(userPlan);
      } catch (e) {
        console.error('Failed to fetch user plan:', e);
      }
    })();
  }, []);
  return plan;
}

async function api(path, opts = {}) {
  const { data: { session } } = await supabase.auth.getSession();
  const token = session?.access_token;
  const headers = { ...(opts.headers || {}) };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (opts.body && !(opts.body instanceof FormData)) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`/api/${path}`, { ...opts, headers });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error || 'Request failed');
  return json;
}

async function acceptInvitationForSession(token, accessToken) {
  if (!token || !accessToken) throw new Error('An invitation token and authenticated session are required');
  if (invitationAcceptanceRequests.has(token)) return invitationAcceptanceRequests.get(token);
  const acceptance = fetch('/api/invitations/accept', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ token }),
  }).then(async (response) => {
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not accept invitation');
    const currentUrl = new URL(window.location.href);
    currentUrl.searchParams.delete('inviteToken');
    currentUrl.searchParams.delete('inviteEmail');
    window.history.replaceState({}, '', `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`);
    return result;
  }).catch((error) => {
    invitationAcceptanceRequests.delete(token);
    throw error;
  });
  invitationAcceptanceRequests.set(token, acceptance);
  return acceptance;
}

// Upload to the user's folder in a private Supabase bucket.
async function uploadToBucket(bucket, file) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not authenticated');
  const filePath = `${session.user.id}/${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const { error } = await supabase.storage.from(bucket).upload(filePath, file, {
    contentType: file.type,
    upsert: false,
  });
  if (error) throw error;
  return { path: filePath };
}

async function uploadPrivateEvidence(file) {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error('Not authenticated');
  const filePath = `${session.user.id}/${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  const { error } = await supabase.storage.from('property-evidence').upload(filePath, file, {
    contentType: file.type,
    upsert: false,
  });
  if (error) throw error;
  return filePath;
}

function Landing({ onGetStarted, onSignIn, loc, updateLoc }) {
  const lang = loc.language;
  const plan = useUserPlan();
  return (
    <div className="min-h-screen bg-gradient-to-b from-slate-50 to-white dark:from-slate-950 dark:to-slate-900">
      <SiteHeader loc={loc} onUpdate={updateLoc} onGetStarted={onGetStarted} onSignIn={onSignIn} ctaLabel={t('getStarted', lang)} />

      <section className="container mx-auto px-6 pt-16 pb-20 md:pt-24 md:pb-28">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-12 items-center">
          <div>
            <Badge className="mb-5 bg-blue-100 text-brand-700 hover:bg-brand-100 dark:bg-brand-900 dark:text-brand-300">{t('appTagline', lang)}</Badge>
            <h1 className="text-4xl md:text-6xl font-bold tracking-tight text-slate-900 dark:text-slate-100 leading-tight">
              {t('landingHeroBefore', lang)} <span className="text-brand-600">{t('landingHeroAfter', lang)}</span>
            </h1>
            <p className="mt-6 text-lg text-slate-600 dark:text-slate-400 max-w-xl">{t('landingSubtitle', lang)}</p>
            <div className="mt-8 flex flex-col sm:flex-row gap-4">
              <Button onClick={onGetStarted} size="lg" className="bg-brand-500 hover:bg-brand-600 text-white shadow-lg shadow-brand-200/50">
                {t('startFree', lang)} <ArrowRight className="ml-2 h-4 w-4"/>
              </Button>
              <Button onClick={onSignIn} variant="outline" size="lg">{t('signIn', lang)}</Button>
            </div>
            <div className="mt-8 grid gap-4 sm:grid-cols-3">
              {[
                {n:'Time-stamped records', l:'Organise photos, contracts and repair notes in one tenancy record.'},
                {n:'Built for landlords & tenants', l:'Streamline inventory, disputes and compliance in one place.'},
                {n:'Free plan', l:'No card required. Start with your first property today.'},
              ].map((s, i) => (
                <div key={i} className="rounded-3xl border border-slate-200 bg-white/90 p-5 text-left shadow-sm dark:border-slate-800 dark:bg-slate-900/80">
                  <div className="text-base font-semibold text-slate-900 dark:text-slate-100">{s.n}</div>
                  <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">{s.l}</p>
                </div>
              ))}
            </div>
          </div>
          <div className="relative">
            <img src="https://images.unsplash.com/photo-1511452885600-a3d2c9148a31?crop=entropy&cs=srgb&fm=jpg&ixid=M3w4NjA1MDV8MHwxfHNlYXJjaHwxfHxwcm9wZXJ0eSUyMG1hbmFnZW1lbnR8ZW58MHx8fGJsdWV8MTc3ODg3OTEyNXww&ixlib=rb-4.1.0&q=85" alt="Properties" className="rounded-2xl shadow-2xl w-full h-[500px] object-cover"/>
            <div className="absolute -bottom-6 -left-6 bg-white dark:bg-slate-800 rounded-xl shadow-xl p-4 flex items-center gap-3 max-w-xs">
              <div className="h-10 w-10 rounded-full bg-green-100 text-green-600 flex items-center justify-center"><CheckCircle2 className="h-5 w-5"/></div>
              <div><div className="text-sm font-semibold text-slate-900 dark:text-slate-100">AI inventory preview</div><div className="text-xs text-slate-500">Example structured observations</div></div>
            </div>
          </div>
        </div>
      </section>

      <section className="bg-slate-50 dark:bg-slate-950 py-20" id="features">
        <div className="container mx-auto px-6">
          <div className="text-center max-w-2xl mx-auto mb-14">
            <Badge className="mb-3 bg-brand-100 text-brand-700">Features</Badge>
            <h2 className="text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100">{t('featuresTitle', lang)}</h2>
            <p className="mt-4 text-slate-600 dark:text-slate-400">{t('featuresSubtitle', lang)}</p>
          </div>
          <div className="grid gap-4 md:grid-cols-3 mb-10 text-center">
            {[
              {title:'Inventory & evidence workflows', desc:'AI assists with room, item and damage observations from photos.'},
              {title:'Tenant-friendly workflows', desc:'Invite tenants, share documents and resolve disputes together.'},
              {title:'Landlord & tenant workflows', desc:'Keep landlords and tenants aligned with fast invites, shared records, and clear dispute tracking.'},
              {title:'Compliance tracking', desc:'Track contracts, rent dates and move-in records in one place.'},
            ].map((item, idx) => (
              <div key={idx} className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
                <div className="text-sm font-semibold uppercase tracking-[0.2em] text-brand-600">{item.title}</div>
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">{item.desc}</p>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {[
              {icon:Camera, title:t('aiInventory', lang), desc:t('inventoryDesc', lang), color:'bg-brand-100 text-brand-600'},
              {icon:FileText, title:t('aiContract', lang), desc:t('contractDesc', lang), color:'bg-purple-100 text-purple-600'},
              {icon:ScanSearch, title:t('aiDamage', lang), desc:t('damageDesc', lang), color:'bg-amber-100 text-amber-600'},
              {icon:TrendingUp, title:t('aiRent', lang), desc:t('rentDesc', lang), color:'bg-cyan-100 text-cyan-600'},
              {icon:Bot, title:t('aiCopilot', lang), desc:t('copilotDesc', lang), color:'bg-violet-100 text-violet-600'},
              {icon:ShieldCheck, title:'Dispute Evidence Builder', desc:'AI organises inventories, inspections, issues and contracts into a reviewable evidence bundle.', color:'bg-rose-100 text-rose-600'},
            ].map((f, i) => (
              <Card key={i} className="border-slate-200 dark:border-slate-800 hover:shadow-lg hover:-translate-y-1 transition-all">
                <CardContent className="pt-6">
                  <div className={`inline-flex h-12 w-12 items-center justify-center rounded-xl ${f.color} mb-4`}><f.icon className="h-6 w-6"/></div>
                  <h3 className="text-lg font-semibold text-slate-900 dark:text-slate-100">{f.title}</h3>
                  <p className="mt-2 text-sm text-slate-600 dark:text-slate-400">{f.desc}</p>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>

      {/* HOW IT WORKS */}
      <section className="py-20 bg-white dark:bg-slate-900" id="how">
        <div className="container mx-auto px-6">
          <div className="text-center max-w-2xl mx-auto mb-14">
            <Badge className="mb-3 bg-brand-100 text-brand-700">How it works</Badge>
            <h2 className="text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100">A clearer tenancy record from check-in to check-out.</h2>
            <p className="mt-4 text-slate-600 dark:text-slate-400">Three steps. A clearer tenancy record.</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 max-w-5xl mx-auto">
            {[
              {n:'01', t:'Add your property', d:'Add a property address and invite your tenant by email.'},
              {n:'02', t:'Capture proof with AI', d:'Snap photos. Upload your contract PDF. AI generates inventories, reads contracts, and tracks compliance.'},
              {n:'03', t:'Build an evidence bundle', d:'When something goes wrong, AI organises your inventories, inspections, issues and contracts for human review.'},
            ].map((s, i) => (
              <div key={i} className="relative p-6 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
                <div className="text-5xl font-black text-brand-500/20 absolute top-3 right-4">{s.n}</div>
                <h3 className="text-xl font-bold text-slate-900 dark:text-slate-100 relative">{s.t}</h3>
                <p className="mt-2 text-sm text-slate-600 dark:text-slate-400 relative">{s.d}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* PRICING */}
      <section className="py-20 bg-slate-50 dark:bg-slate-950" id="pricing">
        <div className="container mx-auto px-6">
          <div className="text-center max-w-2xl mx-auto mb-14">
            <Badge className="mb-3 bg-brand-100 text-brand-700">Pricing</Badge>
            <h2 className="text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100">Simple plans for every portfolio.</h2>
            <p className="mt-4 text-slate-600 dark:text-slate-400">Choose a plan that scales with your properties and gives you AI-backed proof, dispute tools and compliance in one place.</p>
            <p className="mt-4 text-sm text-slate-500">Compare the features in each plan below. Promotional prices apply only while the launch offer is active.</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-6 max-w-5xl mx-auto">
            {(() => {
              const promotion = getPromotionConfig();
              return [
                {name:'Free', price:'£0', period:'forever', features:['1 property', '10 AI runs / month', 'All AI tools', 'Multi-language UI', 'Community support'], cta:'Start free', highlight:false},
                {name:'Pro', price:promotion.plans.pro.standardMonthlyAmount, promotionalPrice:promotion.plans.pro.promotionalMonthlyAmount, promotionEnabled:promotion.plans.pro.enabled, priceId:promotion.plans.pro.standardPriceId, period:'/month, billed monthly', features:['Up to 10 properties', '200 AI runs / month', 'Inventory PDF printing', 'AI Dispute Evidence Builder', 'Tenant invitations', 'Rent and compliance tools'], cta:'Start Pro', highlight:true},
                {name:'Business', price:promotion.plans.business.standardMonthlyAmount, promotionalPrice:promotion.plans.business.promotionalMonthlyAmount, promotionEnabled:promotion.plans.business.enabled, priceId:promotion.plans.business.standardPriceId, period:'/month, billed monthly', features:['Configurable higher property limit', 'Property and tenancy hierarchy', 'AI-assisted property workflows', 'Rent ledger and receipts', 'Inspections and maintenance', 'Compliance tracking'], cta:'Choose Business', highlight:false},
              ];
            })().map((p, i) => (
              <Card key={i} className={`relative ${p.highlight ? 'border-brand-500 border-2 shadow-2xl md:scale-105' : 'border-slate-200 dark:border-slate-800'}`}>
                {p.highlight && <div className="absolute -top-3 left-1/2 -translate-x-1/2 bg-brand-500 text-white text-xs font-bold px-3 py-1 rounded-full">MOST POPULAR</div>}
                <CardHeader>
                  <CardTitle className="text-xl">{p.name}</CardTitle>
                  {p.promotionEnabled && <Badge className="mb-2 bg-emerald-100 text-emerald-800">50% OFF – LAUNCH OFFER</Badge>}
                  <div className="mt-2">
                    {p.promotionEnabled && <span className="mr-2 text-lg text-slate-400 line-through">{p.price}</span>}
                    <span className="text-4xl font-black text-slate-900 dark:text-slate-100">{p.promotionEnabled ? p.promotionalPrice : p.price}</span>
                    <span className="text-slate-500 text-sm ml-1">{p.period}</span>
                  </div>
                </CardHeader>
                <CardContent>
                  <ul className="space-y-2 mb-6">{p.features.map((f, j) => <li key={j} className="flex gap-2 text-sm text-slate-700 dark:text-slate-300"><CheckCircle2 className="h-4 w-4 text-brand-500 flex-shrink-0 mt-0.5"/>{f}</li>)}</ul>
                  {p.name === 'Pro' ? (
                    <Button
                      onClick={async () => {
                        try {
                          const { data: { session } } = await supabase.auth.getSession();
                          if (!session) { toast.error('Please sign in first'); return; }
                          const res = await fetch('/api/stripe/create-checkout-session', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                            body: JSON.stringify({ price_id: p.priceId })
                          });
                          const { url, error } = await res.json();
                          if (error) throw new Error(error);
                          window.location.href = url;
                        } catch (e) {
                          toast.error(e.message || 'Failed to start checkout');
                        }
                      }}
                      className={`w-full bg-brand-500 hover:bg-brand-600 text-white`}
                    >
                      {p.cta}
                    </Button>
                  ) : p.name === 'Business' ? (
                    <Button
                      onClick={async () => {
                        try {
                          const { data: { session } } = await supabase.auth.getSession();
                          if (!session) { toast.error('Please sign in first'); return; }
                          const res = await fetch('/api/stripe/create-checkout-session', {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` },
                            body: JSON.stringify({ price_id: p.priceId })
                          });
                          const { url, error } = await res.json();
                          if (error) throw new Error(error);
                          window.location.href = url;
                        } catch (e) {
                          toast.error(e.message || 'Failed to start checkout');
                        }
                      }}
                      className="w-full"
                      variant="outline"
                    >
                      {p.cta}
                    </Button>
                  ) : (
                    <Button onClick={onGetStarted} className="w-full" variant="outline">{p.cta}</Button>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </section>

      {/* ABOUT */}
      <section className="py-20 bg-ink-700 text-white" id="about">
        <div className="container mx-auto px-6 grid grid-cols-1 md:grid-cols-2 gap-10 items-center">
          <div>
            <Badge className="mb-3 bg-brand-500 text-white hover:bg-brand-500">About HomeProof</Badge>
            <h2 className="text-3xl md:text-4xl font-bold">A practical record for every part of a tenancy.</h2>
            <p className="mt-4 text-slate-300">HomeProof brings property records, tenant workflows and AI-assisted document review into one application.</p>
            <p className="mt-3 text-slate-300">HomeProof helps organise photos, documents and messages into structured, time-stamped tenancy records. AI outputs are generated observations and must be reviewed before use.</p>
            <p className="mt-3 text-brand-400 font-semibold">Proof for every part of your tenancy.</p>
          </div>
          <div className="grid grid-cols-2 gap-4">
            {[
              {n:'Tenancy records', l:'Organise photos, contracts and repair notes together.'},
              {n:'AI assistance', l:'Create structured observations from photos and documents.'},
              {n:'Shared workflows', l:'Connect landlord and tenant messages, documents and requests.'},
              {n:'Plan options', l:'Start with the Free plan and choose a paid plan when needed.'},
            ].map((s, i) => (
              <div key={i} className="p-5 rounded-xl bg-white/5 backdrop-blur border border-white/10">
                <div className="text-3xl font-black text-brand-500">{s.n}</div>
                <div className="text-xs text-slate-300 mt-1">{s.l}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* FAQ */}
      <section className="py-20 bg-slate-50 dark:bg-slate-950" id="faq">
        <div className="container mx-auto px-6 max-w-3xl">
          <div className="text-center mb-12">
            <Badge className="mb-3 bg-brand-100 text-brand-700">FAQ</Badge>
            <h2 className="text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100">Frequently asked questions</h2>
          </div>
          <div className="space-y-3">
            {[
              {q:'Is HomeProof legally binding evidence?', a:'No. HomeProof records documents and generates AI-assisted summaries. It does not verify facts or provide legal advice. Review outputs and seek qualified professional advice for disputes.'},
              {q:'Do I need to be a landlord to use it?', a:'Tenants can use their personal tenancy dashboard for rent, maintenance, inspections, shared documents, messages and notifications. Landlord AI tools are not currently part of tenant navigation.'},
              {q:'How does the AI work?', a:'AI features process submitted photos or text to produce structured summaries and observations. Review all outputs before relying on them; they are not legal advice.'},
              {q:'Can I export my data?', a:'Inventory PDF printing is available. A full account-data export is not currently offered.'},
              {q:'What countries does it support?', a:'The interface offers multiple languages and currencies. Tenancy-law information is jurisdiction-specific and should be checked with a qualified professional.'},
              {q:'How secure is my data?', a:'The application uses authenticated sessions and server-side access checks. For information about data processing and retention, review the Privacy Policy.'},
            ].map((f, i) => (
              <details key={i} className="group p-5 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 [&_summary::-webkit-details-marker]:hidden">
                <summary className="flex items-center justify-between cursor-pointer font-semibold text-slate-900 dark:text-slate-100">{f.q}<ArrowRight className="h-4 w-4 transition-transform group-open:rotate-90"/></summary>
                <p className="mt-3 text-sm text-slate-600 dark:text-slate-400">{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="py-20">
        <div className="container mx-auto px-6 text-center">
          <h2 className="text-3xl md:text-4xl font-bold text-slate-900 dark:text-slate-100">Ready to upgrade your tenancy?</h2>
          <p className="mt-4 text-slate-600 dark:text-slate-400 max-w-xl mx-auto">Free plan available. No credit card required.</p>
          <Button onClick={onGetStarted} size="lg" className="mt-8 bg-brand-500 hover:bg-brand-600">{t('startFree', lang)} <ArrowRight className="ml-2 h-4 w-4"/></Button>
        </div>
      </section>

      <SiteFooter />
    </div>
  );
}

function AuthPage({ mode, setMode, onSuccess, onBack, loc }) {
  const lang = loc?.language || 'en';
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [name, setName] = useState('');
  const [role, setRole] = useState('landlord');
  const [loading, setLoading] = useState(false);
  const [resetCooldown, setResetCooldown] = useState(0);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteToken, setInviteToken] = useState('');

  useEffect(() => {
    if (!resetCooldown) return;
    const timer = window.setInterval(() => {
      setResetCooldown((value) => Math.max(0, value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [resetCooldown]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const invite = params.get('inviteEmail')?.trim();
    const token = params.get('inviteToken')?.trim();
    if (invite) {
      setInviteEmail(invite);
      setEmail((current) => current || invite);
      setRole('tenant');
    }
    if (token) setInviteToken(token);
  }, []);

  async function handle(e) {
    e.preventDefault();
    setLoading(true);
    try {
      if (mode === 'signup') {
        // Server-side signup (auto-confirms email for smooth UX)
        const res = await fetch('/api/auth/signup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, name, role, inviteToken: inviteToken || undefined }),
        });
        const j = await res.json();
        if (!res.ok) throw new Error(j.error || 'Signup failed');
        // Now sign in
        const { error: siErr } = await supabase.auth.signInWithPassword({ email, password });
        if (siErr) throw siErr;
        if (inviteToken) {
          const session = await supabase.auth.getSession();
          const accessToken = session.data.session?.access_token;
          if (!accessToken) throw new Error('Could not establish your tenant session');
          await acceptInvitationForSession(inviteToken, accessToken);
        }
        toast.success('Welcome to HomeProof!');
        onSuccess();
      } else if (mode === 'forgot') {
        const trimmedEmail = email.trim();
        if (!trimmedEmail) throw new Error('Please enter the email address for your account.');
        const response = await fetch('/api/auth/recover', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: trimmedEmail }),
        });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Unable to send recovery email.');
        toast.success('Password reset email sent. Check your inbox.');
        setResetCooldown(60);
        setMode('login');
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email, password });
        if (error) throw error;
        if (inviteToken) {
          const session = await supabase.auth.getSession();
          await acceptInvitationForSession(inviteToken, session.data.session?.access_token);
        }
        toast.success('Welcome back!');
        onSuccess();
      }
    } catch (err) {
      const message = err?.message || err?.error_description || err?.msg || JSON.stringify(err);
      toast.error(message || 'Unable to send recovery email.');
    } finally { setLoading(false); }
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-white via-brand-50 to-white dark:from-slate-950 dark:via-slate-900 dark:to-slate-950 flex items-center justify-center p-6">
      <div className="w-full max-w-md">
        <button onClick={onBack} className="mb-6 inline-flex items-center text-sm text-slate-600 dark:text-slate-400 hover:text-slate-900"><ChevronLeft className="h-4 w-4 mr-1"/>Back</button>
        <Card className="border-slate-200 dark:border-slate-800 shadow-xl">
          <CardHeader>
            <div className="flex items-center gap-2 mb-2">
              <Link href="/" aria-label="Home">
                <img src="/logo.png" alt="HomeProof" className="h-14 w-auto origin-left"/>
              </Link>
            </div>
            <CardTitle>{mode === 'signup' ? t('createAccount', lang) : t('welcomeBack', lang)}</CardTitle>
            <CardDescription>{mode === 'signup' ? t('appTagline', lang) : t('signIn', lang)}</CardDescription>
          </CardHeader>
          <CardContent>
            <form onSubmit={handle} className="space-y-4">
              {mode === 'signup' && (<>
                <div>
                  <Label htmlFor="name">{t('name', lang)}</Label>
                  <Input id="name" value={name} onChange={(e)=>setName(e.target.value)} required/>
                </div>
                <div>
                  <Label>{t('landlord', lang)}</Label>
                  <p className="mt-1 text-sm text-slate-500 dark:text-slate-400">
                    Create an account to manage your properties. Tenants join through an invitation from their landlord.
                  </p>
                </div>
              </>)}
              <div>
                <Label htmlFor="email">{t('email', lang)}</Label>
                <Input id="email" type="email" value={email} onChange={(e)=>setEmail(e.target.value)} required/>
                {mode === 'signup' && inviteEmail ? (
                  <p className="mt-2 text-sm text-slate-500 dark:text-slate-400">You were invited with <strong>{inviteEmail}</strong>. Sign up with that email to link your tenancy automatically.</p>
                ) : null}
              </div>
              {mode !== 'forgot' && (
                <div>
                  <Label htmlFor="password">{t('password', lang)}</Label>
                  <Input id="password" type="password" minLength={6} value={password} onChange={(e)=>setPassword(e.target.value)} required/>
                  {mode === 'login' && (
                    <button type="button" onClick={() => window.location.href = '/reset-password'} className="mt-2 text-sm text-brand-600 hover:underline">
                      Forgot password?
                    </button>
                  )}
                </div>
              )}
              <Button type="submit" className="w-full bg-brand-500 hover:bg-brand-600" disabled={loading || (mode === 'forgot' && resetCooldown > 0)}>
                {loading ? <Loader2 className="h-4 w-4 animate-spin"/> : (
                  mode === 'signup' ? t('signUp', lang) : mode === 'forgot' ? 'Send reset link' : t('signIn', lang)
                )}
              </Button>
              {mode === 'forgot' && resetCooldown > 0 && (
                <div className="mt-2 text-sm text-slate-600 dark:text-slate-400">Please wait {resetCooldown} second{resetCooldown === 1 ? '' : 's'} before requesting another reset.</div>
              )}
            </form>
            <p className="mt-4 text-sm text-center text-slate-600 dark:text-slate-400">
              {mode === 'signup' ? 'Already have an account?' : mode === 'forgot' ? 'Remembered your password?' : "Don't have an account?"}{' '}
              <button onClick={() => setMode(mode === 'signup' ? 'login' : mode === 'forgot' ? 'login' : 'signup')} className="text-brand-600 hover:underline font-medium">
                {mode === 'signup' ? t('signIn', lang) : mode === 'forgot' ? t('signIn', lang) : t('signUp', lang)}
              </button>
            </p>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function PropertyCreateDialog({ onCreated, planInfo, currentCount }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    name: '', address_line1: '', address_line2: '', city: '', postcode: '', country: 'UK',
    property_type: 'standalone', bedrooms: '', bathrooms: '', floor_count: '', description: '',
  });
  const [loading, setLoading] = useState(false);
  const entitlement = getPropertyEntitlement(planInfo?.plan || planInfo?.plan_id);
  const limitReached = entitlement.enabled
    && typeof entitlement.allowance === 'number'
    && typeof currentCount === 'number'
    && currentCount >= entitlement.allowance;

  async function submit() {
    setLoading(true);
    try {
      await api('properties', { method: 'POST', body: JSON.stringify(form) });
      toast.success('Property added');
      setOpen(false);
      setForm({ name: '', address_line1: '', address_line2: '', city: '', postcode: '', country: 'UK', property_type: 'standalone', bedrooms: '', bathrooms: '', floor_count: '', description: '' });
      onCreated();
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  if (limitReached) {
    return (
      <Button
        className="bg-brand-500 hover:bg-brand-600"
        type="button"
        title="Upgrade your plan to add more properties"
        onClick={() => router.push('/upgrade')}
      >
        <Plus className="h-4 w-4 mr-2"/>Upgrade plan
      </Button>
    );
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button className="bg-brand-500 hover:bg-brand-600" type="button"><Plus className="h-4 w-4 mr-2"/>Add property</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Add a property</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div><Label>Property name</Label><Input value={form.name} onChange={(e)=>setForm({...form,name:e.target.value})} /></div>
          <div><Label>Address line 1</Label><Input value={form.address_line1} onChange={(e)=>setForm({...form,address_line1:e.target.value})} /></div>
          <div><Label>Address line 2</Label><Input value={form.address_line2} onChange={(e)=>setForm({...form,address_line2:e.target.value})} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label>City</Label><Input value={form.city} onChange={(e)=>setForm({...form,city:e.target.value})} /></div>
            <div><Label>Postcode</Label><Input value={form.postcode} onChange={(e)=>setForm({...form,postcode:e.target.value})} /></div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div><Label>Bedrooms</Label><Input type="number" min="0" value={form.bedrooms} onChange={(e)=>setForm({...form,bedrooms:e.target.value})}/></div>
            <div><Label>Bathrooms</Label><Input type="number" min="0" value={form.bathrooms} onChange={(e)=>setForm({...form,bathrooms:e.target.value})}/></div>
            <div><Label>Floors</Label><Input type="number" min="0" value={form.floor_count} onChange={(e)=>setForm({...form,floor_count:e.target.value})}/></div>
          </div>
          <div><Label>Property type</Label><Input value={form.property_type} onChange={(e)=>setForm({...form,property_type:e.target.value})}/></div>
          <div><Label>Description</Label><Textarea rows={3} value={form.description} onChange={(e)=>setForm({...form,description:e.target.value})}/></div>
        </div>
        <DialogFooter className="flex flex-col gap-3">
          <Button onClick={submit} disabled={loading || !form.name || !form.address_line1} className="bg-brand-500 hover:bg-brand-600">{loading ? <Loader2 className="h-4 w-4 animate-spin"/> : 'Add property'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PropertyEditDialog({ property, onSaved }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({
    name: property.name || '',
    address_line1: property.address_line1 || '',
    address_line2: property.address_line2 || '',
    city: property.city || '',
    postcode: property.postcode || '',
    country: property.country || 'UK',
    property_type: property.property_type || 'standalone',
    bedrooms: property.bedrooms ?? '',
    bathrooms: property.bathrooms ?? '',
    floor_count: property.floor_count ?? '',
    description: property.description || '',
  });
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setForm({
      name: property.name || '',
      address_line1: property.address_line1 || '',
      address_line2: property.address_line2 || '',
      city: property.city || '',
      postcode: property.postcode || '',
      country: property.country || 'UK',
      property_type: property.property_type || 'standalone',
      bedrooms: property.bedrooms ?? '',
      bathrooms: property.bathrooms ?? '',
      floor_count: property.floor_count ?? '',
      description: property.description || '',
    });
  }, [property]);

  async function submit() {
    setLoading(true);
    try {
      await api(`properties/${property.id}`, {
        method: 'PATCH',
        body: JSON.stringify(form),
      });
      toast.success('Property updated');
      setOpen(false);
      onSaved();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => {
      setOpen(value);
      if (value) {
        setForm({
          name: property.name || '',
          address_line1: property.address_line1 || '',
          address_line2: property.address_line2 || '',
          city: property.city || '',
          postcode: property.postcode || '',
          country: property.country || 'UK',
          property_type: property.property_type || 'standalone',
          bedrooms: property.bedrooms ?? '',
          bathrooms: property.bathrooms ?? '',
          floor_count: property.floor_count ?? '',
          description: property.description || '',
        });
      }
    }}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm"><Wrench className="h-4 w-4 mr-2"/>Edit</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Edit property</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div><Label>Property name</Label><Input value={form.name} onChange={(e)=>setForm({...form,name:e.target.value})} /></div>
          <div><Label>Address line 1</Label><Input value={form.address_line1} onChange={(e)=>setForm({...form,address_line1:e.target.value})} /></div>
          <div><Label>Address line 2</Label><Input value={form.address_line2} onChange={(e)=>setForm({...form,address_line2:e.target.value})} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label>City</Label><Input value={form.city} onChange={(e)=>setForm({...form,city:e.target.value})} /></div>
            <div><Label>Postcode</Label><Input value={form.postcode} onChange={(e)=>setForm({...form,postcode:e.target.value})} /></div>
          </div>
        </div>
        <DialogFooter className="flex flex-col gap-3">
          <Button onClick={submit} disabled={loading || !form.name || !form.address_line1} className="bg-brand-500 hover:bg-brand-600">
            {loading ? <Loader2 className="h-4 w-4 animate-spin"/> : 'Save changes'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function PropertyPhotosDialog({ property, detail, onSaved }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [currentPhotos, setCurrentPhotos] = useState(() => {
    const urls = detail?.property?.photo_urls || property.photo_urls || [];
    const paths = detail?.property?.photo_paths || property.photo_paths || [];
    return urls.map((url, index) => ({ url, path: paths[index] })).filter((photo) => photo.path);
  });
  const [loading, setLoading] = useState(false);
  const minPhotos = 5;
  const maxPhotos = 10;
  const currentCount = currentPhotos.length;
  const totalCount = currentCount + files.length;
  const atMaxPhotos = currentCount >= maxPhotos;

  useEffect(() => {
    const urls = detail?.property?.photo_urls || property.photo_urls || [];
    const paths = detail?.property?.photo_paths || property.photo_paths || [];
    setCurrentPhotos(urls.map((url, index) => ({ url, path: paths[index] })).filter((photo) => photo.path));
  }, [detail?.property?.photo_urls, detail?.property?.photo_paths, property.photo_urls, property.photo_paths]);

  function onFilesChange(e) {
    const arr = Array.from(e.target.files || []);
    const allowed = arr.slice(0, Math.max(0, maxPhotos - currentCount));
    if (allowed.length < arr.length) {
      toast.error(`You can upload up to ${maxPhotos} photos total. Extra files were ignored.`);
    }
    setFiles(allowed);
    setPreviews(allowed.map((file) => URL.createObjectURL(file)));
  }

  function removePhoto(index) {
    setCurrentPhotos((photos) => photos.filter((_, i) => i !== index));
  }

  async function submit() {
    if (files.length === 0 && currentPhotos.length === 0) {
      toast.error(`Add at least ${minPhotos} photos to save`);
      return;
    }
    if (totalCount < minPhotos) {
      toast.error(`Please upload at least ${minPhotos} photos in total.`);
      return;
    }
    if (totalCount > maxPhotos) {
      toast.error(`You can upload at most ${maxPhotos} photos total.`);
      return;
    }
    setLoading(true);
    try {
      const uploadedPaths = [];
      for (const file of files) {
        const uploaded = await uploadToBucket('property-photos', file);
        uploadedPaths.push(uploaded.path);
      }
      const updatedPaths = [...currentPhotos.map((photo) => photo.path), ...uploadedPaths];
      await api(`properties/${property.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ photo_urls: updatedPaths }),
      });
      toast.success('Property photos updated');
      setOpen(false);
      setFiles([]);
      setPreviews([]);
      onSaved();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm"><Camera className="h-4 w-4 mr-2"/>Manage photos</Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Manage property photos</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <div>
            <Label>Current photos</Label>
            {currentPhotos.length > 0 ? (
              <div className="grid grid-cols-2 gap-2">
                {currentPhotos.map((photo, index) => (
                  <div key={index} className="relative overflow-hidden rounded-lg border">
                    <img src={photo.url} alt={`Photo ${index + 1}`} className="h-28 w-full object-cover" />
                    <button type="button" onClick={() => removePhoto(index)} className="absolute top-2 right-2 rounded-full bg-black/70 p-1 text-white">
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-slate-500">No photos uploaded yet.</p>
            )}
          </div>
          <div>
            <Label>Upload new photos</Label>
            <p className="text-sm text-slate-500 mb-2">Total photos: {currentCount} uploaded, {files.length} selected. Minimum {minPhotos}, maximum {maxPhotos}.</p>
            <Input type="file" accept="image/*" multiple onChange={onFilesChange} disabled={atMaxPhotos} />
            {atMaxPhotos && (
              <p className="mt-2 text-sm text-red-600">You have reached the maximum of {maxPhotos} photos. Remove one before adding more.</p>
            )}
            {previews.length > 0 && (
              <div className="grid grid-cols-3 gap-2 mt-3">
                {previews.map((src, index) => (
                  <img key={index} src={src} alt={`Preview ${index + 1}`} className="h-24 w-full object-cover rounded" />
                ))}
              </div>
            )}
          </div>
        </div>
        <DialogFooter className="flex flex-col gap-3">
          <Button onClick={submit} disabled={loading} className="bg-brand-500 hover:bg-brand-600">
            {loading ? <Loader2 className="h-4 w-4 animate-spin"/> : 'Save photos'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AIInventoryTool({ properties, loc }) {
  const [propertyId, setPropertyId] = useState('');
  const [inventoryTitle, setInventoryTitle] = useState('');
  const [tenancyId, setTenancyId] = useState('');
  const [roomId, setRoomId] = useState('');
  const [communalAreaId, setCommunalAreaId] = useState('');
  const [rooms, setRooms] = useState([]);
  const [communalAreas, setCommunalAreas] = useState([]);
  const [files, setFiles] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [manualMode, setManualMode] = useState(false);
  const [requestId, setRequestId] = useState('');
  const [inventoryId, setInventoryId] = useState('');
  const [savedInventories, setSavedInventories] = useState([]);
  const [saving, setSaving] = useState(false);
  const [complianceFile, setComplianceFile] = useState(null);
  const [tenancies, setTenancies] = useState([]);
  const [shareTenancyId, setShareTenancyId] = useState('');
  const [sharing, setSharing] = useState(false);
  const [reviewDetails, setReviewDetails] = useState({ shares: [], comments: [], versions: [] });
  const [landlordComment, setLandlordComment] = useState('');

  useEffect(() => {
    let active = true;
    if (!propertyId) {
      setSavedInventories([]);
      setRooms([]);
      return () => { active = false; };
    }
    api(`properties/${propertyId}`)
      .then((response) => {
        if (active) {
          setSavedInventories(response.inventories || []);
          setRooms(response.rooms || []);
        }
      })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load saved inventories'); });
    return () => { active = false; };
  }, [propertyId]);

  useEffect(() => {
    let active = true;
    if (!propertyId) {
      setCommunalAreas([]);
      return () => { active = false; };
    }
    const property = properties.find((item) => item.id === propertyId);
    const scope = property?.building_id
      ? `building_id=${encodeURIComponent(property.building_id)}`
      : `property_id=${encodeURIComponent(propertyId)}`;
    api(`communal-areas?${scope}`)
      .then((response) => { if (active) setCommunalAreas(response.communal_areas || []); })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load communal areas'); });
    return () => { active = false; };
  }, [api, properties, propertyId]);

  useEffect(() => {
    let active = true;
    if (!propertyId) {
      setTenancies([]);
      return () => { active = false; };
    }
    api('tenancies')
      .then((response) => {
        const property = properties.find((item) => item.id === propertyId);
        const matches = (response.tenancies || []).filter((tenancy) => (
          tenancy.property_id === propertyId
          || (property?.building_id && tenancy.scope === 'building' && tenancy.building_id === property.building_id)
        ));
        if (active) setTenancies(matches);
      })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load tenancies for sharing'); });
    return () => { active = false; };
  }, [api, properties, propertyId]);

  useEffect(() => {
    let active = true;
    if (!inventoryId) {
      setReviewDetails({ shares: [], comments: [], versions: [] });
      return () => { active = false; };
    }
    api(`inventories/${inventoryId}`)
      .then((response) => {
        if (active) setReviewDetails({ shares: response.shares || [], comments: response.comments || [], versions: response.versions || [] });
      })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load inventory review'); });
    return () => { active = false; };
  }, [api, inventoryId]);

  useEffect(() => () => previews.forEach((preview) => URL.revokeObjectURL(preview)), [previews]);

  function onFiles(e) {
    const arr = Array.from(e.target.files || []);
    setFiles(arr);
    setPreviews(arr.map((f) => URL.createObjectURL(f)));
  }

  async function generate() {
    if (!propertyId || files.length === 0) { toast.error('Pick a property and at least one photo'); return; }
    const activeRequestId = requestId || crypto.randomUUID();
    setRequestId(activeRequestId);
    setLoading(true); setResult(null); setInventoryId('');
    try {
      toast.info('Uploading photos...');
      const photoPaths = [];
      for (const f of files) photoPaths.push(await uploadPrivateEvidence(f));
      toast.info('AI is analyzing photos...');
      const { inventory } = await api('inventories/generate', {
        method: 'POST',
        body: JSON.stringify({
          property_id: propertyId,
          building_id: properties.find((property) => property.id === propertyId)?.building_id || null,
          tenancy_id: tenancyId || null,
          room_id: roomId || null,
          communal_area_id: communalAreaId || null,
          title: inventoryTitle.trim() || undefined,
          request_id: activeRequestId,
          photo_paths: photoPaths,
        }),
      });
      setResult(inventory.ai_inventory_json);
      setInventoryId(inventory.id);
      setInventoryTitle(inventory.title || '');
      setManualMode(false);
      setRequestId('');
      setSavedInventories((current) => [inventory, ...current.filter((saved) => saved.id !== inventory.id)]);
      toast.success('Inventory generated!');
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  async function createManualInventory() {
    if (!propertyId) { toast.error('Pick a property first'); return; }
    if (!inventoryTitle.trim()) { toast.error('Enter an inventory title'); return; }
    const activeRequestId = requestId || crypto.randomUUID();
    setRequestId(activeRequestId);
    setSaving(true);
    try {
      const photoPaths = [];
      for (const file of files) photoPaths.push(await uploadPrivateEvidence(file));
      const document = {
        ...(result || { summary: '', rooms: [] }),
        source: 'manual',
        review_status: 'draft',
      };
      const { inventory } = await api('inventories', {
        method: 'POST',
        body: JSON.stringify({
          property_id: propertyId,
          building_id: properties.find((property) => property.id === propertyId)?.building_id || null,
          tenancy_id: tenancyId || null,
          room_id: roomId || null,
          communal_area_id: communalAreaId || null,
          title: inventoryTitle.trim(),
          request_id: activeRequestId,
          photo_paths: photoPaths,
          ai_inventory_json: document,
        }),
      });
      setResult(inventory.ai_inventory_json);
      setInventoryId(inventory.id);
      setInventoryTitle(inventory.title);
      setRequestId('');
      setManualMode(false);
      setSavedInventories((current) => [inventory, ...current.filter((saved) => saved.id !== inventory.id)]);
      toast.success('Inventory draft saved');
    } catch (error) {
      toast.error(error.message || 'Unable to save inventory draft');
    } finally {
      setSaving(false);
    }
  }

  async function saveReview() {
    if (!inventoryId || !result) return;
    setSaving(true);
    try {
      const { inventory } = await api(`inventories/${inventoryId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ai_inventory_json: result,
          title: inventoryTitle,
          status: 'reviewed',
          base_version: result.version || 1,
        }),
      });
      setResult(inventory.ai_inventory_json);
      setSavedInventories((current) => [inventory, ...current.filter((saved) => saved.id !== inventory.id)]);
      toast.success('Reviewed inventory saved');
    } catch (error) { toast.error(error.message || 'Unable to save reviewed inventory'); }
    finally { setSaving(false); }
  }

  async function shareInventory() {
    if (!inventoryId || !shareTenancyId) return;
    setSharing(true);
    try {
      await api(`inventories/${inventoryId}/share`, {
        method: 'POST',
        body: JSON.stringify({ tenancy_id: shareTenancyId }),
      });
      setShareTenancyId('');
      const response = await api(`inventories/${inventoryId}`);
      setReviewDetails({ shares: response.shares || [], comments: response.comments || [], versions: response.versions || [] });
      toast.success('Inventory shared with the tenancy');
    } catch (error) { toast.error(error.message || 'Unable to share inventory'); }
    finally { setSharing(false); }
  }

  async function unshareInventory(share) {
    setSharing(true);
    try {
      await api(`inventories/${inventoryId}/share?tenancy_id=${encodeURIComponent(share.tenancy_id)}`, {
        method: 'DELETE',
      });
      const response = await api(`inventories/${inventoryId}`);
      setReviewDetails({ shares: response.shares || [], comments: response.comments || [], versions: response.versions || [] });
      toast.success('Inventory access revoked; review history has been retained');
    } catch (error) {
      toast.error(error.message || 'Unable to unshare inventory');
    } finally {
      setSharing(false);
    }
  }

  async function addLandlordComment(event, share) {
    event.preventDefault();
    const body = landlordComment.trim();
    if (!body) return;
    setSharing(true);
    try {
      await api(`inventory-shares/${share.id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ finding_ref: 'summary', comment_type: 'comment', body, inventory_version: result?.version || 1 }),
      });
      setLandlordComment('');
      const response = await api(`inventories/${inventoryId}`);
      setReviewDetails({ shares: response.shares || [], comments: response.comments || [], versions: response.versions || [] });
      toast.success('Shared landlord comment added');
    } catch (error) {
      toast.error(error.message || 'Unable to add landlord comment');
    } finally {
      setSharing(false);
    }
  }

  const lang = loc?.language || 'en';
  const selectedProperty = properties.find(p => p.id === propertyId);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Camera className="h-5 w-5 text-brand-600"/>{t('aiInventory', lang)}</CardTitle>
        <CardDescription>{t('inventoryDesc', lang)}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <Label>{t('properties', lang)}</Label>
          <Select value={propertyId} onValueChange={(value) => {
            setPropertyId(value);
            setInventoryTitle('');
            setTenancyId('');
            setRoomId('');
            setCommunalAreaId('');
            setInventoryId('');
            setResult(null);
            setManualMode(false);
            setRequestId('');
          }}>
            <SelectTrigger><SelectValue placeholder={t('selectProperty', lang)}/></SelectTrigger>
            <SelectContent>
              {properties.map(p => <SelectItem key={p.id} value={p.id}>{p.address_line1}{p.postcode ? `, ${p.postcode}` : ''}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <Label htmlFor="inventory-title">Inventory title</Label>
          <Input id="inventory-title" value={inventoryTitle} maxLength={200} onChange={(event) => setInventoryTitle(event.target.value)} placeholder="e.g. Move-in inventory"/>
        </div>
        <div className="grid gap-3 md:grid-cols-3">
          <div className="space-y-1">
            <Label>Link tenancy (optional)</Label>
            <Select value={tenancyId || 'none'} onValueChange={(value) => setTenancyId(value === 'none' ? '' : value)}>
              <SelectTrigger><SelectValue placeholder="No tenancy selected"/></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No tenancy selected</SelectItem>
                {tenancies.map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_label || tenancy.building_label || 'Tenancy'} · {tenancy.status}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>Room (optional)</Label>
            <Select value={roomId || 'none'} onValueChange={(value) => {
              setRoomId(value === 'none' ? '' : value);
              if (value !== 'none') setCommunalAreaId('');
            }}>
              <SelectTrigger><SelectValue placeholder="Whole property"/></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">Whole property</SelectItem>
                {rooms.map((room) => <SelectItem key={room.id} value={room.id}>{room.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <Label>Communal area (optional)</Label>
            <Select value={communalAreaId || 'none'} onValueChange={(value) => {
              setCommunalAreaId(value === 'none' ? '' : value);
              if (value !== 'none') setRoomId('');
            }}>
              <SelectTrigger><SelectValue placeholder="No communal area"/></SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No communal area</SelectItem>
                {communalAreas.map((area) => <SelectItem key={area.id} value={area.id}>{area.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        {savedInventories.length > 0 && (
          <div>
            <Label>Saved inventories</Label>
            <Select value={inventoryId} onValueChange={(id) => {
              const saved = savedInventories.find((inventory) => inventory.id === id);
              if (saved) {
                setInventoryId(saved.id);
                setResult(saved.ai_inventory_json);
                setInventoryTitle(saved.title || '');
                setManualMode(saved.ai_inventory_json?.source === 'manual');
              }
            }}>
              <SelectTrigger><SelectValue placeholder="Choose a saved inventory"/></SelectTrigger>
              <SelectContent>
                {savedInventories.map((inventory) => (
                  <SelectItem key={inventory.id} value={inventory.id}>
                    {inventory.title || new Date(inventory.created_at).toLocaleDateString()} · {inventory.status || inventory.ai_inventory_json?.review_status || 'draft'}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <div>
          <Label>{t('photos', lang)}</Label>
          <Input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={onFiles}/>
        </div>
        {previews.length > 0 && (
          <div className="grid grid-cols-4 gap-2">{previews.map((u,i)=><img key={i} src={u} className="h-20 w-full object-cover rounded" alt=""/>)}</div>
        )}
        <Button onClick={generate} disabled={loading} className="w-full bg-brand-500 hover:bg-brand-600">
          {loading ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Generating...</> : <><Sparkles className="h-4 w-4 mr-2"/>{t('generateInventory', lang)}</>}
        </Button>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={() => {
            setManualMode(true);
            setInventoryId('');
            setResult({ summary: '', rooms: [], source: 'manual', review_status: 'draft', version: 1 });
            setInventoryTitle((current) => current || `${selectedProperty?.name || selectedProperty?.address_line1 || 'Property'} inventory`);
            setRequestId('');
          }} disabled={!propertyId || loading || saving}>
            Create manually
          </Button>
          {manualMode && !inventoryId && (
            <Button type="button" onClick={createManualInventory} disabled={saving || !propertyId || !inventoryTitle.trim()}>
              {saving ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Saving...</> : 'Save inventory draft'}
            </Button>
          )}
        </div>
        {result && <>
          {result.source !== 'manual' && <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            AI-generated observations are a draft, not verified evidence or a legal assessment. Review and correct each item before sharing or relying on it.
          </div>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Badge variant="outline">{result.review_status || 'draft'} · version {result.version || 1}</Badge>
            <Button type="button" onClick={saveReview} disabled={saving || !inventoryId}>
              {saving ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Saving...</> : 'Save reviewed inventory'}
            </Button>
          </div>
          {inventoryId && (
            <div className="rounded-lg border p-3 space-y-3">
              <h4 className="font-semibold text-sm">Share and tenant feedback</h4>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Select value={shareTenancyId} onValueChange={setShareTenancyId}>
                  <SelectTrigger><SelectValue placeholder="Choose an active tenancy"/></SelectTrigger>
                  <SelectContent>
                    {tenancies
                      .filter((tenancy) => tenancy.status === 'active' && !reviewDetails.shares.some((share) => share.tenancy_id === tenancy.id && !share.revoked_at))
                      .map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_label || tenancy.building_label || 'Tenancy'} · {(tenancy.occupants || []).map((occupant) => occupant.email).filter(Boolean).join(', ') || 'Tenant'}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Button type="button" onClick={shareInventory} disabled={sharing || !shareTenancyId || result.review_status !== 'reviewed'}>
                  {sharing ? 'Sharing...' : 'Share reviewed inventory'}
                </Button>
              </div>
              {reviewDetails.shares.map((share) => (
                <div key={share.id} className="rounded border p-2 text-sm">
                  <div>{share.revoked_at ? `Unshared ${new Date(share.revoked_at).toLocaleString()}` : `Shared ${new Date(share.shared_at).toLocaleString()}`}</div>
                  <div>Receipt acknowledged: {share.receipt_acknowledged_at ? new Date(share.receipt_acknowledged_at).toLocaleString() : 'No'}</div>
                  <div>Tenant position: {share.tenant_position || 'not recorded'}{share.tenant_position_at ? ` · ${new Date(share.tenant_position_at).toLocaleString()}` : ''}</div>
                  {!share.revoked_at && <div className="mt-2 flex flex-wrap items-center gap-2">
                    <Button type="button" size="sm" variant="outline" disabled={sharing} onClick={() => unshareInventory(share)}>Unshare</Button>
                    <form onSubmit={(event) => addLandlordComment(event, share)} className="flex min-w-0 flex-1 gap-2">
                      <Input value={landlordComment} onChange={(event) => setLandlordComment(event.target.value)} maxLength={5000} placeholder="Add a comment visible to this tenancy"/>
                      <Button type="submit" size="sm" disabled={sharing || !landlordComment.trim()}>Comment</Button>
                    </form>
                  </div>}
                </div>
              ))}
              {reviewDetails.versions.length > 0 && (
                <div className="space-y-1">
                  <h5 className="font-medium">Version history</h5>
                  {reviewDetails.versions.map((version) => (
                    <div key={version.version} className="text-xs text-slate-600">
                      Version {version.version} · {version.snapshot?.status || 'saved'}
                      {version.actor?.name ? ` · ${version.actor.name}` : ''}
                      {version.created_at ? ` · ${new Date(version.created_at).toLocaleString()}` : ''}
                    </div>
                  ))}
                </div>
              )}
              {reviewDetails.comments.length === 0 ? <p className="text-sm text-slate-500">No shared comments yet.</p> : (
                <div className="space-y-2">
                  {reviewDetails.comments.map((comment) => (
                    <div key={comment.id} className="rounded border p-2 text-sm">
                      <div className="flex flex-wrap justify-between gap-2"><Badge variant="outline">{comment.author?.role === 'landlord' ? 'Landlord comment' : comment.comment_type.replace('_', ' ')}</Badge><time className="text-xs text-slate-500">{comment.author?.name ? `${comment.author.name} · ` : ''}{new Date(comment.created_at).toLocaleString()}</time></div>
                      <p className="mt-1 text-xs text-slate-600">{JSON.stringify(comment.finding_snapshot)}</p>
                      <p className="mt-1">{comment.body}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
          <div className="flex justify-end -mb-2"><PrintInventoryButton data={result} propertyAddress={selectedProperty?.address_line1}/></div>
          <InventoryResult data={result} editable onChange={setResult}/>
        </>}
      </CardContent>
    </Card>
  );
}

function TenantInventoriesTab({ api, tenancyId }) {
  const [inventories, setInventories] = useState([]);
  const [selectedShareId, setSelectedShareId] = useState('');
  const [loading, setLoading] = useState(true);
  const [savingComment, setSavingComment] = useState(false);
  const [savingAcknowledgement, setSavingAcknowledgement] = useState(false);
  const [comment, setComment] = useState({ finding_ref: '', comment_type: 'comment', body: '' });
  const [position, setPosition] = useState('not_recorded');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const response = await api(`tenant/inventories${tenancyId ? `?tenancy_id=${encodeURIComponent(tenancyId)}` : ''}`);
      const rows = response.inventories || [];
      setInventories(rows);
      setSelectedShareId((current) => rows.some((row) => row.share.id === current) ? current : rows[0]?.share.id || '');
    } catch (error) {
      toast.error(error.message || 'Unable to load shared inventories');
    } finally {
      setLoading(false);
    }
  }, [api, tenancyId]);

  useEffect(() => { load(); }, [load]);

  const selected = inventories.find((inventory) => inventory.share.id === selectedShareId);
  const data = selected?.ai_inventory_json || {};
  const inventoryVersion = data.version || 1;
  useEffect(() => {
    setPosition(selected?.share.tenant_position_version === inventoryVersion
      ? selected.share.tenant_position
      : 'not_recorded');
  }, [selectedShareId, selected?.share.tenant_position, selected?.share.tenant_position_version, inventoryVersion]);
  const positionSavedForVersion = selected?.share.tenant_position_version === inventoryVersion;
  const acknowledgedForVersion = selected?.share.receipt_acknowledged_version === inventoryVersion;
  const findings = [
    { value: 'summary', label: 'Overall summary' },
    ...(data.rooms || []).flatMap((room, roomIndex) => [
      { value: `room:${roomIndex}`, label: `${room.name || `Room ${roomIndex + 1}`} · room notes` },
      ...(room.items || []).map((item, itemIndex) => ({
        value: `room:${roomIndex}:item:${itemIndex}`,
        label: `${room.name || `Room ${roomIndex + 1}`} · ${item.item || `Item ${itemIndex + 1}`}`,
      })),
    ]),
  ];

  async function submitComment(event) {
    event.preventDefault();
    if (!selected || !comment.finding_ref || !comment.body.trim()) return;
    setSavingComment(true);
    try {
      await api(`inventory-shares/${selected.share.id}/comments`, {
        method: 'POST',
        body: JSON.stringify({ ...comment, inventory_version: data.version || 1 }),
      });
      setComment({ finding_ref: '', comment_type: 'comment', body: '' });
      await load();
      toast.success('Feedback added to the inventory audit trail');
    } catch (error) { toast.error(error.message || 'Unable to submit feedback'); }
    finally { setSavingComment(false); }
  }

  async function acknowledge() {
    if (!selected) return;
    setSavingAcknowledgement(true);
    try {
      await api(`inventory-shares/${selected.share.id}/acknowledgement`, {
        method: 'POST',
        body: JSON.stringify({ acknowledged: true }),
      });
      await load();
      toast.success('Receipt acknowledgement recorded');
    } catch (error) { toast.error(error.message || 'Unable to record acknowledgement'); }
    finally { setSavingAcknowledgement(false); }
  }

  async function savePosition() {
    if (!selected) return;
    setSavingAcknowledgement(true);
    try {
      await api(`inventory-shares/${selected.share.id}/acknowledgement`, {
        method: 'POST',
        body: JSON.stringify({ position }),
      });
      await load();
      toast.success('Agreement position recorded separately from receipt acknowledgement');
    } catch (error) { toast.error(error.message || 'Unable to record agreement position'); }
    finally { setSavingAcknowledgement(false); }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Shared inventories</CardTitle>
        <CardDescription>Review the landlord-shared inventory, original photographs, and your recorded feedback.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin"/></div>
          : inventories.length === 0 ? <p className="py-6 text-center text-sm text-slate-500">No inventories have been shared with your tenancy.</p>
            : (
              <>
                <Select value={selectedShareId} onValueChange={setSelectedShareId}>
                  <SelectTrigger><SelectValue placeholder="Choose a shared inventory"/></SelectTrigger>
                  <SelectContent>
                    {inventories.map((inventory) => (
                      <SelectItem key={inventory.share.id} value={inventory.share.id}>
                        {inventory.title || inventory.property_label || 'Inventory'} · v{inventory.ai_inventory_json?.version || 1}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selected && (
                  <>
                    <div className="rounded border p-3 text-sm">
                      <h3 className="font-semibold">{selected.title || 'Shared inventory'}</h3>
                      <p>{selected.property_label}{selected.address ? ` · ${selected.address}` : ''}</p>
                      {(selected.room_label || selected.communal_area_label) && (
                        <p>Area: {selected.room_label || selected.communal_area_label}</p>
                      )}
                      <p className="text-xs text-slate-500">
                        Created {new Date(selected.created_at).toLocaleString()}
                        {selected.updated_at ? ` · Updated ${new Date(selected.updated_at).toLocaleString()}` : ''}
                        {selected.creator?.name ? ` · By ${selected.creator.name}` : ''}
                      </p>
                    </div>
                    <p className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                      AI observations are not verified facts. Acknowledging receipt only records that you received this inventory; it does not mean you agree with it.
                    </p>
                    {selected.photos?.length > 0 ? (
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                        {selected.photos.map((photo, index) => <img key={index} src={photo} alt={`Original inventory photo ${index + 1}`} onClick={() => window.open(photo, '_blank', 'noopener,noreferrer')} className="h-28 w-full cursor-zoom-in rounded border bg-slate-100 object-contain"/>)}
                      </div>
                    ) : <p className="text-sm text-slate-500">No accessible original photos are attached to this inventory.</p>}
                    <InventoryResult data={data}/>
                    <div className="rounded-lg border p-4 space-y-3">
                      <h3 className="font-semibold">Receipt and position</h3>
                      <p className="text-sm">
                        Receipt acknowledged for this version: {acknowledgedForVersion
                          ? new Date(selected.share.receipt_acknowledged_at).toLocaleString()
                          : 'Not yet'}
                      </p>
                      <Button type="button" onClick={acknowledge} disabled={savingAcknowledgement || acknowledgedForVersion}>
                        {savingAcknowledgement ? 'Recording...' : acknowledgedForVersion ? 'Receipt acknowledged' : 'Acknowledge receipt'}
                      </Button>
                      <Label htmlFor="inventory-position">Your position (separate from receipt acknowledgement)</Label>
                      <Select value={position} onValueChange={setPosition}>
                        <SelectTrigger id="inventory-position"><SelectValue/></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="not_recorded">No agreement position recorded</SelectItem>
                          <SelectItem value="agrees">I agree with the inventory</SelectItem>
                          <SelectItem value="disagrees">I disagree with the inventory</SelectItem>
                        </SelectContent>
                      </Select>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={savePosition}
                        disabled={savingAcknowledgement
                          || (positionSavedForVersion && position === selected.share.tenant_position)
                          || (!positionSavedForVersion && position === 'not_recorded')}
                      >
                        {savingAcknowledgement ? 'Recording...' : positionSavedForVersion ? 'Save changed position' : 'Save agreement position'}
                      </Button>
                    </div>
                    <form onSubmit={submitComment} className="rounded-lg border p-4 space-y-3">
                      <h3 className="font-semibold">Comment on a finding</h3>
                      <div className="space-y-1">
                        <Label>Finding</Label>
                        <Select value={comment.finding_ref} onValueChange={(finding_ref) => setComment((current) => ({ ...current, finding_ref }))}>
                          <SelectTrigger><SelectValue placeholder="Select a summary, room, or item"/></SelectTrigger>
                          <SelectContent>{findings.map((finding) => <SelectItem key={finding.value} value={finding.value}>{finding.label}</SelectItem>)}</SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-1">
                        <Label>Feedback type</Label>
                        <Select value={comment.comment_type} onValueChange={(comment_type) => setComment((current) => ({ ...current, comment_type }))}>
                          <SelectTrigger><SelectValue/></SelectTrigger>
                          <SelectContent>
                            <SelectItem value="comment">Comment</SelectItem>
                            <SelectItem value="existing_defect">Report a pre-existing defect</SelectItem>
                            <SelectItem value="inaccuracy">Report an inaccurate description</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <Textarea value={comment.body} onChange={(event) => setComment((current) => ({ ...current, body: event.target.value }))} maxLength={5000} placeholder="Describe your comment or correction"/>
                      <Button type="submit" disabled={savingComment || !comment.finding_ref || !comment.body.trim()}>
                        {savingComment ? 'Submitting...' : 'Add comment'}
                      </Button>
                    </form>
                    <div className="space-y-2">
                      <h3 className="font-semibold">Feedback history</h3>
                      {(selected.comments || []).length === 0 ? <p className="text-sm text-slate-500">No comments yet.</p> : selected.comments.map((item) => (
                        <div key={item.id} className="rounded border p-3 text-sm">
                          <div className="flex flex-wrap justify-between gap-2"><Badge variant="outline">{item.comment_type.replace('_', ' ')}</Badge><time className="text-xs text-slate-500">{item.author?.name ? `${item.author.name} · ` : ''}{new Date(item.created_at).toLocaleString()}</time></div>
                          <p className="mt-1 text-xs text-slate-600">Inventory v{item.inventory_version} · {JSON.stringify(item.finding_snapshot)}</p>
                          <p className="mt-1">{item.body}</p>
                        </div>
                      ))}
                    </div>
                    <div className="space-y-2">
                      <h3 className="font-semibold">Activity</h3>
                      {(selected.audit_events || []).map((event) => (
                        <div key={event.id} className="text-xs text-slate-500">{event.event_type.replaceAll('_', ' ')} · {new Date(event.created_at).toLocaleString()}</div>
                      ))}
                    </div>
                  </>
                )}
              </>
            )}
      </CardContent>
    </Card>
  );
}

function InventoryResult({ data, editable = false, onChange = () => {} }) {
  function addRoom() {
    const currentRooms = data.rooms || [];
    onChange({
      ...data,
      rooms: [...currentRooms, {
        name: `Room ${currentRooms.length + 1}`,
        walls_condition: 'unknown',
        floor_condition: 'unknown',
        overall_notes: '',
        items: [],
      }],
    });
  }
  function addItem(roomIndex) {
    onChange({
      ...data,
      rooms: data.rooms.map((room, index) => index === roomIndex
        ? { ...room, items: [...room.items, { item: '', description: '', quantity: 1, condition: 'unknown', notes: '' }] }
        : room),
    });
  }
  function updateRoom(roomIndex, field, value) {
    onChange({ ...data, rooms: data.rooms.map((room, index) => index === roomIndex ? { ...room, [field]: value } : room) });
  }
  function updateItem(roomIndex, itemIndex, field, value) {
    onChange({
      ...data,
      rooms: data.rooms.map((room, index) => index !== roomIndex ? room : {
        ...room,
        items: room.items.map((item, currentItemIndex) => currentItemIndex === itemIndex ? { ...item, [field]: value } : item),
      }),
    });
  }
  return (
    <div className="mt-4 space-y-4 border-t pt-4">
      {editable ? (
        <div className="space-y-1">
          <Label>Summary</Label>
          <Textarea value={data.summary || ''} onChange={(event) => onChange({ ...data, summary: event.target.value })}/>
        </div>
      ) : data.summary && <div className="p-3 rounded-lg bg-blue-50 text-sm text-blue-900"><strong>Summary:</strong> {data.summary}</div>}
      {(data.rooms || []).map((room, i) => (
        <div key={i} className="border rounded-lg p-3">
          <div className="flex items-center justify-between mb-2">
            {editable ? <Input aria-label={`Room ${i + 1} name`} value={room.name || ''} onChange={(event) => updateRoom(i, 'name', event.target.value)} className="max-w-xs font-semibold"/> : <h4 className="font-semibold text-slate-900">{room.name}</h4>}
            <div className="flex gap-1 text-xs">
              {editable ? (
                <>
                  <Select value={room.walls_condition || 'unknown'} onValueChange={(value) => updateRoom(i, 'walls_condition', value)}>
                    <SelectTrigger className="w-32"><SelectValue/></SelectTrigger>
                    <SelectContent>{['excellent', 'good', 'fair', 'poor', 'damaged', 'unknown'].map((value) => <SelectItem key={value} value={value}>Walls: {value}</SelectItem>)}</SelectContent>
                  </Select>
                  <Select value={room.floor_condition || 'unknown'} onValueChange={(value) => updateRoom(i, 'floor_condition', value)}>
                    <SelectTrigger className="w-32"><SelectValue/></SelectTrigger>
                    <SelectContent>{['excellent', 'good', 'fair', 'poor', 'damaged', 'unknown'].map((value) => <SelectItem key={value} value={value}>Floor: {value}</SelectItem>)}</SelectContent>
                  </Select>
                </>
              ) : (
                <>
                  {room.walls_condition && <Badge variant="outline">walls: {room.walls_condition}</Badge>}
                  {room.floor_condition && <Badge variant="outline">floor: {room.floor_condition}</Badge>}
                </>
              )}
            </div>
          </div>
          {editable ? <Textarea aria-label={`${room.name} notes`} value={room.overall_notes || ''} onChange={(event) => updateRoom(i, 'overall_notes', event.target.value)} className="mb-2"/> : room.overall_notes && <p className="text-xs text-slate-600 mb-2">{room.overall_notes}</p>}
          <table className="w-full text-sm">
            <thead><tr className="text-left text-slate-500 text-xs"><th className="py-1">Item</th><th>Description</th><th>Qty</th><th>Condition</th><th>Notes</th></tr></thead>
            <tbody>{(room.items||[]).map((it,j) => (
              <tr key={j} className="border-t">
                <td className="py-1.5">{editable ? <Input aria-label={`Item ${j + 1}`} value={it.item || ''} onChange={(event) => updateItem(i, j, 'item', event.target.value)}/> : it.item}</td>
                <td>{editable ? <Input aria-label={`Item ${j + 1} description`} value={it.description || ''} onChange={(event) => updateItem(i, j, 'description', event.target.value)}/> : it.description}</td>
                <td>{editable ? <Input aria-label={`Item ${j + 1} quantity`} type="number" min="0" value={it.quantity ?? ''} onChange={(event) => updateItem(i, j, 'quantity', event.target.value === '' ? '' : Number(event.target.value))}/> : it.quantity}</td>
                <td>{editable ? <Select value={it.condition || 'unknown'} onValueChange={(value) => updateItem(i, j, 'condition', value)}><SelectTrigger className="w-32"><SelectValue/></SelectTrigger><SelectContent>{['excellent', 'good', 'fair', 'poor', 'damaged', 'unknown'].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent></Select> : <ConditionBadge c={it.condition}/>}</td>
                <td className="text-slate-600 text-xs">{editable ? <Input aria-label={`Item ${j + 1} notes`} value={it.notes || ''} onChange={(event) => updateItem(i, j, 'notes', event.target.value)}/> : it.notes}</td>
              </tr>
            ))}</tbody>
          </table>
          {editable && <Button type="button" variant="outline" size="sm" onClick={() => addItem(i)}>Add item</Button>}
        </div>
      ))}
      {editable && <Button type="button" variant="outline" onClick={addRoom}>Add room or area</Button>}
    </div>
  );
}

function ConditionBadge({ c }) {
  const map = { excellent: 'bg-green-100 text-green-700', good: 'bg-blue-100 text-brand-700', fair: 'bg-yellow-100 text-yellow-700', poor: 'bg-orange-100 text-orange-700', damaged: 'bg-red-100 text-red-700' };
  return <span className={`text-xs px-2 py-0.5 rounded ${map[c] || 'bg-slate-100 text-slate-700'}`}>{c}</span>;
}

function AgreementWorkflow({ api, profile, properties, tenantTenancyId }) {
  const [tenancies, setTenancies] = useState([]);
  const [contracts, setContracts] = useState([]);
  const [tenancyId, setTenancyId] = useState('');
  const [selectedContractId, setSelectedContractId] = useState('');
  const [draftText, setDraftText] = useState('');
  const [signatureName, setSignatureName] = useState('');
  const [signatureConsent, setSignatureConsent] = useState(false);
  const [declineReason, setDeclineReason] = useState('');
  const [previewing, setPreviewing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [contractResult, tenancyResult] = await Promise.all([
        profile?.role === 'tenant' && tenantTenancyId
          ? api(`contracts?tenancy_id=${encodeURIComponent(tenantTenancyId)}`)
          : api('contracts'),
        profile?.role === 'landlord' ? api('tenancies') : api('tenant/tenancies'),
      ]);
      const contractRows = contractResult.contracts || [];
      const tenancyRows = tenancyResult.tenancies || [];
      setContracts(profile?.role === 'tenant' && tenantTenancyId
        ? contractRows.filter((contract) => contract.tenancy_id === tenantTenancyId)
        : contractRows);
      setTenancies(profile?.role === 'tenant' && tenantTenancyId
        ? tenancyRows.filter((tenancy) => tenancy.id === tenantTenancyId)
        : tenancyRows);
      if (profile?.role === 'tenant') setTenancyId(tenantTenancyId || '');
      setSelectedContractId((current) => (
        contractRows.some((contract) => contract.id === current && (profile?.role !== 'tenant' || contract.tenancy_id === tenantTenancyId))
          ? current
          : (profile?.role === 'tenant' && tenantTenancyId
            ? contractRows.find((contract) => contract.tenancy_id === tenantTenancyId)?.id || ''
            : contractRows[0]?.id || '')
      ));
    } catch (error) {
      toast.error(error.message || 'Unable to load tenancy agreements');
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role, tenantTenancyId]);

  useEffect(() => { load(); }, [load]);

  const selectedContract = contracts.find((contract) => contract.id === selectedContractId) || null;

  useEffect(() => {
    if (selectedContract) {
      setDraftText(selectedContract.draft_text || selectedContract.raw_text || selectedContract.issued_content?.text || '');
      setPreviewing(false);
    }
  }, [selectedContract]);

  const eligibleTenancies = tenancies.filter((tenancy) => (
    tenancy.status === 'active'
    && (!tenancy.end_date || tenancy.end_date >= new Date().toISOString().slice(0, 10))
  ));
  const issuedText = selectedContract?.issued_content?.text || selectedContract?.draft_text || selectedContract?.raw_text || '';
  const ownSignature = selectedContract?.signatures?.find((signature) => signature.signer_id === profile?.id && signature.signer_role === 'tenant');
  const pendingSignatures = (selectedContract?.signatures || []).filter((signature) => signature.signer_role === 'tenant' && signature.status === 'pending');

  async function generate() {
    if (!tenancyId) {
      toast.error('Select a tenancy');
      return;
    }
    setSaving(true);
    try {
      const result = await api('contracts/generate', {
        method: 'POST',
        body: JSON.stringify({ tenancy_id: tenancyId }),
      });
      toast.success('Agreement draft created');
      setSelectedContractId(result.contract.id);
      await load();
    } catch (error) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }

  async function updateContract(action) {
    if (!selectedContract) {
      toast.error('Select an agreement');
      return;
    }
    setSaving(true);
    try {
      const body = action === 'draft'
        ? { draft_text: draftText, change_reason: 'Landlord saved agreement draft' }
        : action === 'review'
          ? { draft_text: draftText, status: 'landlord_review', change_reason: 'Landlord marked agreement ready for issue' }
        : action === 'issue'
          ? { action: 'issue' }
          : action === 'cancel'
            ? { action: 'cancel' }
            : action === 'revise'
              ? { action: 'revise', draft_text: draftText }
          : action === 'tenant_sign'
            ? { action: 'tenant_sign', signature_name: signatureName, signature_consent: signatureConsent }
            : action === 'tenant_decline'
              ? { action: 'tenant_decline', decline_reason: declineReason }
            : { action: 'landlord_countersign', signature_name: signatureName, signature_consent: signatureConsent };
      const result = await api(`contracts/${selectedContract.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      toast.success(action === 'draft' ? 'Draft saved' : action === 'review' ? 'Agreement marked ready for review' : action === 'issue' ? 'Agreement issued'
        : action === 'tenant_sign' ? 'Agreement signed'
          : action === 'tenant_decline' ? 'Agreement declined'
            : action === 'revise' ? 'A new editable version was created'
              : action === 'cancel' ? 'Agreement cancelled' : 'Agreement countersigned');
      setSignatureConsent(false);
      setSignatureName('');
      setDeclineReason('');
      if (action === 'revise' && result.contract?.id) setSelectedContractId(result.contract.id);
      await load();
    } catch (error) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }

  function printAgreement() {
    if (!selectedContract) return;
    const printWindow = window.open('', '_blank', 'noopener,noreferrer');
    if (!printWindow) {
      toast.error('Allow pop-ups to print the agreement');
      return;
    }
    const text = profile?.role === 'tenant' || !['draft', 'landlord_review'].includes(selectedContract.status)
      ? issuedText
      : draftText;
    printWindow.document.write(`<html><head><title>Tenancy Agreement</title></head><body><pre style="white-space:pre-wrap;font-family:Arial, sans-serif">${text.replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character]))}</pre></body></html>`);
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tenancy agreement workflow</CardTitle>
        <CardDescription>Prepare, preview, issue and sign a version-preserved agreement. Templates are editable starting points, not legal advice or a guarantee of legal compliance.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {profile?.role === 'landlord' && (
          <div className="grid gap-3 md:grid-cols-[1fr_auto]">
            <div><Label>Eligible active tenancy</Label><Select value={tenancyId} onValueChange={setTenancyId}><SelectTrigger><SelectValue placeholder="Select a tenancy"/></SelectTrigger><SelectContent>{eligibleTenancies.map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_label || tenancy.building_label || tenancy.property?.address_line1 || tenancy.building?.name || tenancy.id}{tenancy.rooms?.length ? ` · ${tenancy.rooms.map((room) => room.name).join(', ')}` : ''}</SelectItem>)}</SelectContent></Select></div>
            <div className="flex items-end"><Button onClick={generate} disabled={saving || !tenancyId} className="bg-brand-500 hover:bg-brand-600 text-white">Create agreement draft</Button></div>
          </div>
        )}
        {loading ? <div className="py-8 text-center text-slate-500"><Loader2 className="mr-2 inline h-4 w-4 animate-spin"/>Loading agreements...</div>
          : contracts.length === 0 ? <p className="text-sm text-slate-500">No agreements yet.</p>
          : (
            <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
              <div className="space-y-2">{contracts.map((contract) => (
                <button key={contract.id} type="button" onClick={() => setSelectedContractId(contract.id)} className={`w-full rounded-lg border p-3 text-left ${selectedContractId === contract.id ? 'border-brand-500 bg-brand-50' : ''}`}>
                  <div className="text-sm font-semibold">Agreement v{contract.version || 1}</div>
                  <div className="mt-1 text-xs text-slate-500">{contract.status.replace(/_/g, ' ')}</div>
                  <div className="mt-1 text-xs text-slate-500">{contract.issued_at ? `Issued ${new Date(contract.issued_at).toLocaleDateString()}` : 'Not issued'}</div>
                </button>
              ))}</div>
              {selectedContract ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge variant="outline">{selectedContract.status.replace(/_/g, ' ')}</Badge>
                    <Button size="sm" variant="outline" onClick={() => setPreviewing((current) => !current)}>{previewing ? 'Return to editor' : 'Preview agreement'}</Button>
                    <Button size="sm" variant="outline" onClick={printAgreement}>Print / download agreement</Button>
                    {selectedContract.signed_file_url && (
                      <a href={selectedContract.signed_file_url} target="_blank" rel="noreferrer">
                        <Button size="sm" variant="outline" type="button">Download signed PDF</Button>
                      </a>
                    )}
                  </div>
                  {profile?.role === 'landlord' && ['draft', 'landlord_review'].includes(selectedContract.status) && !previewing ? (
                    <div><Label>Editable agreement draft</Label><Textarea rows={18} value={draftText} onChange={(event) => setDraftText(event.target.value)} /></div>
                  ) : (
                    <div className="space-y-2">
                      {previewing && <p className="text-xs font-medium text-slate-500">Preview — {selectedContract.issued_at ? 'issued content' : 'current draft'}</p>}
                      <pre className="max-h-[520px] overflow-auto whitespace-pre-wrap rounded border bg-slate-50 p-4 text-sm">{profile?.role === 'tenant' || !['draft', 'landlord_review'].includes(selectedContract.status) ? issuedText : draftText}</pre>
                    </div>
                  )}
                  {profile?.role === 'landlord' && ['draft', 'landlord_review'].includes(selectedContract.status) && (
                    <div className="flex flex-wrap gap-2"><Button size="sm" variant="outline" onClick={() => updateContract('draft')} disabled={saving}>Save draft</Button><Button size="sm" variant="outline" onClick={() => updateContract('review')} disabled={saving}>Mark ready for issue</Button><Button size="sm" onClick={() => updateContract('issue')} disabled={saving}>Issue to occupants</Button></div>
                  )}
                  {profile?.role === 'landlord' && ['issued', 'partially_signed', 'tenant_signed', 'declined'].includes(selectedContract.status) && (
                    <div className="rounded border p-3">
                      <div className="font-medium text-sm">Signing progress</div>
                      <div className="mt-2 space-y-1 text-sm">
                        {(selectedContract.signatures || []).map((signature) => (
                          <div key={signature.id} className="flex flex-wrap justify-between gap-2">
                            <span>{signature.signer_role === 'landlord' ? 'Landlord' : 'Tenant'}{signature.signature_name ? `: ${signature.signature_name}` : ''}</span>
                            <span>{signature.status.replace(/_/g, ' ')}{signature.signed_at ? ` · ${new Date(signature.signed_at).toLocaleString()}` : ''}</span>
                          </div>
                        ))}
                        {pendingSignatures.length > 0 && <p className="mt-2 text-xs text-amber-700">{pendingSignatures.length} tenant signature(s) outstanding.</p>}
                      </div>
                    </div>
                  )}
                  {profile?.role === 'landlord' && !['cancelled', 'superseded', 'countersigned', 'draft', 'landlord_review'].includes(selectedContract.status) && (
                    <div className="flex flex-wrap gap-2">
                      {selectedContract.status === 'tenant_signed' && (
                        <div className="w-full space-y-3 rounded border p-3">
                          <p className="text-sm">All required tenant signatures are complete. Countersign to complete and lock this agreement.</p>
                          <div><Label>Landlord countersignature name</Label><Input value={signatureName} onChange={(event) => setSignatureName(event.target.value)} /></div>
                          <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={signatureConsent} onChange={(event) => setSignatureConsent(event.target.checked)} /><span>I confirm this landlord countersignature and consent to the electronic record.</span></label>
                          <Button onClick={() => updateContract('landlord_countersign')} disabled={saving || !signatureName || !signatureConsent}>Countersign agreement</Button>
                        </div>
                      )}
                      {selectedContract.status !== 'countersigned' && <Button size="sm" variant="outline" onClick={() => updateContract('revise')} disabled={saving}>Create revised version</Button>}
                      {!['declined', 'countersigned'].includes(selectedContract.status) && <Button size="sm" variant="destructive" onClick={() => updateContract('cancel')} disabled={saving}>Cancel agreement</Button>}
                    </div>
                  )}
                  {profile?.role === 'tenant' && ['issued', 'partially_signed'].includes(selectedContract.status) && ownSignature?.status === 'pending' && (
                    <div className="space-y-3 rounded border p-3">
                      <p className="text-xs text-slate-600">By typing your name and continuing, you consent to an electronic record of this tenancy agreement. This is not a third-party e-sign provider certificate.</p>
                      <p className="text-xs font-semibold">Review the complete agreement above before deciding.</p>
                      <div><Label>Typed signature name</Label><Input value={signatureName} onChange={(event) => setSignatureName(event.target.value)} /></div>
                      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={signatureConsent} onChange={(event) => setSignatureConsent(event.target.checked)} /><span>I have reviewed the agreement and consent to signing electronically.</span></label>
                      <Button onClick={() => updateContract('tenant_sign')} disabled={saving || !signatureName || !signatureConsent}>Sign agreement</Button>
                      <div><Label>Reason for declining</Label><Textarea rows={3} value={declineReason} onChange={(event) => setDeclineReason(event.target.value)} maxLength={2000}/></div>
                      <Button variant="outline" onClick={() => updateContract('tenant_decline')} disabled={saving || !declineReason.trim()}>Decline agreement</Button>
                    </div>
                  )}
                  {profile?.role === 'tenant' && ownSignature && (
                    <p className="rounded border bg-slate-50 p-3 text-sm">Your response: <strong>{ownSignature.status}</strong>
                      {ownSignature.signed_at ? ` · ${new Date(ownSignature.signed_at).toLocaleString()}` : ''}
                      {ownSignature.decline_reason ? ` · ${ownSignature.decline_reason}` : ''}
                    </p>
                  )}
                  {selectedContract.status === 'countersigned' && <Badge className="bg-emerald-100 text-emerald-700">Completed — both parties can download the signed PDF</Badge>}
                  {selectedContract.status === 'declined' && <p className="rounded border border-amber-300 bg-amber-50 p-3 text-sm">This agreement was declined{selectedContract.decline_reason ? `: ${selectedContract.decline_reason}` : ''}. The landlord may prepare and issue a revised version.</p>}
                  {(selectedContract.versions?.length > 0 || selectedContract.audit_events?.length > 0) && (
                    <details className="rounded border p-3">
                      <summary className="cursor-pointer text-sm font-medium">Version and signing history</summary>
                      <div className="mt-3 space-y-2 text-xs">
                        {(selectedContract.versions || []).map((version) => (
                          <div key={version.id} className="border-b pb-2">
                            <strong>Version {version.version}</strong> · {version.change_reason || (version.issued_at ? 'Issued snapshot' : 'Draft snapshot')} · {new Date(version.created_at).toLocaleString()}
                            {version.issued_text && <pre className="mt-1 max-h-32 overflow-auto whitespace-pre-wrap">{version.issued_text}</pre>}
                          </div>
                        ))}
                        {(selectedContract.audit_events || []).map((event) => (
                          <div key={event.id}>{event.event_type.replace(/_/g, ' ')} · {new Date(event.created_at).toLocaleString()}{event.event_data?.reason ? ` · ${event.event_data.reason}` : ''}</div>
                        ))}
                      </div>
                    </details>
                  )}
                </div>
              ) : null}
            </div>
          )}
      </CardContent>
    </Card>
  );
}

function AIContractTool({ api, properties }) {
  const [tenancyId, setTenancyId] = useState('');
  const [tenancies, setTenancies] = useState([]);
  const [file, setFile] = useState(null);
  const [rawText, setRawText] = useState('');
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);

  useEffect(() => {
    (async () => {
      const all = [];
      for (const p of properties) {
        try { const r = await api(`properties/${p.id}`); for (const t of (r.tenancies||[])) all.push({ ...t, property: p }); } catch {}
      }
      setTenancies(all);
    })();
  }, [api, properties]);

  async function uploadAndParse() {
    if (!tenancyId || !file) { toast.error('Pick a tenancy and a PDF'); return; }
    setLoading(true); setResult(null);
    try {
      toast.info('Uploading & extracting text...');
      const fd = new FormData();
      fd.append('file', file);
      fd.append('tenancy_id', tenancyId);
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch('/api/contracts/upload-and-parse', { method: 'POST', body: fd, headers: { 'Authorization': `Bearer ${session.access_token}` } });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed');
      setResult(json.ai);
      toast.success('Contract analyzed!');
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  async function parseText() {
    if (!tenancyId || !rawText.trim()) { toast.error('Pick a tenancy and paste text'); return; }
    setLoading(true); setResult(null);
    try {
      const { contract } = await api('contracts/parse', { method: 'POST', body: JSON.stringify({ tenancy_id: tenancyId, raw_text: rawText }) });
      setResult(contract.ai_summary_json);
      toast.success('Contract analyzed!');
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><FileText className="h-5 w-5 text-purple-600"/>AI Contract Reader</CardTitle>
        <CardDescription>Upload a tenancy agreement PDF (or paste text). AI extracts rights, obligations, and red flags.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <Label>Tenancy</Label>
          <Select value={tenancyId} onValueChange={setTenancyId}>
            <SelectTrigger><SelectValue placeholder="Select a tenancy"/></SelectTrigger>
            <SelectContent>
              {tenancies.map(t => <SelectItem key={t.id} value={t.id}>{t.property.address_line1} · {t.tenant_email || 'no tenant'}</SelectItem>)}
            </SelectContent>
          </Select>
          {tenancies.length === 0 && <p className="text-xs text-slate-500 mt-1">Create a tenancy first (in Properties tab).</p>}
        </div>
        <Tabs defaultValue="pdf">
          <TabsList><TabsTrigger value="pdf">Upload PDF</TabsTrigger><TabsTrigger value="text">Paste text</TabsTrigger></TabsList>
          <TabsContent value="pdf" className="space-y-3">
            <Input type="file" accept=".pdf,application/pdf" onChange={(e)=>setFile(e.target.files?.[0]||null)}/>
            <Button onClick={uploadAndParse} disabled={loading} className="w-full bg-purple-600 hover:bg-purple-700">
              {loading ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Analyzing...</> : <><Upload className="h-4 w-4 mr-2"/>Upload & analyze</>}
            </Button>
          </TabsContent>
          <TabsContent value="text" className="space-y-3">
            <Textarea rows={8} placeholder="Paste contract text here..." value={rawText} onChange={(e)=>setRawText(e.target.value)}/>
            <Button onClick={parseText} disabled={loading} className="w-full bg-purple-600 hover:bg-purple-700">
              {loading ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Analyzing...</> : <><Sparkles className="h-4 w-4 mr-2"/>Analyze contract</>}
            </Button>
          </TabsContent>
        </Tabs>
        {result && <ContractResult data={result}/>}
      </CardContent>
    </Card>
  );
}

function ContractResult({ data }) {
  return (
    <div className="mt-4 space-y-4 border-t pt-4">
      {data.plain_english_summary && <div className="p-3 rounded-lg bg-purple-50 text-sm text-purple-900">{data.plain_english_summary}</div>}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        <ListBlock title="Your rights" items={data.tenant_rights} color="green"/>
        <ListBlock title="Your obligations" items={data.tenant_obligations} color="blue"/>
        <ListBlock title="Landlord rights" items={data.landlord_rights} color="slate"/>
        <ListBlock title="Landlord obligations" items={data.landlord_obligations} color="slate"/>
      </div>
      {data.notice_periods && (
        <div className="p-3 border rounded-lg">
          <h4 className="font-semibold text-sm mb-2">Notice periods</h4>
          <p className="text-sm text-slate-600">Tenant → Landlord: {data.notice_periods.tenant_to_landlord || '—'}</p>
          <p className="text-sm text-slate-600">Landlord → Tenant: {data.notice_periods.landlord_to_tenant || '—'}</p>
        </div>
      )}
      {data.red_flags && data.red_flags.length > 0 && (
        <div className="p-3 border-2 border-red-200 bg-red-50 rounded-lg">
          <h4 className="font-semibold text-sm mb-2 text-red-800 flex items-center gap-1"><AlertTriangle className="h-4 w-4"/>Red flags</h4>
          <ul className="text-sm text-red-800 list-disc pl-5 space-y-1">{data.red_flags.map((r,i)=><li key={i}>{r}</li>)}</ul>
        </div>
      )}
    </div>
  );
}

function ListBlock({ title, items, color }) {
  const c = { green: 'bg-green-50 border-green-200', blue: 'bg-blue-50 border-blue-200', slate: 'bg-slate-50 border-slate-200' }[color];
  return (
    <div className={`p-3 border rounded-lg ${c}`}>
      <h4 className="font-semibold text-sm mb-2">{title}</h4>
      <ul className="text-sm space-y-1 list-disc pl-4">{(items||[]).map((x,i)=><li key={i}>{x}</li>)}</ul>
    </div>
  );
}

function AIDamageDetector({ properties }) {
  const [propertyId, setPropertyId] = useState('');
  const [beforeFiles, setBeforeFiles] = useState([]);
  const [afterFiles, setAfterFiles] = useState([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);

  async function compare() {
    if (!propertyId || beforeFiles.length === 0 || afterFiles.length === 0) { toast.error('Pick property and both photo sets'); return; }
    setLoading(true); setResult(null);
    try {
      toast.info('Uploading photos...');
      const beforeUrls = []; for (const f of beforeFiles) beforeUrls.push((await uploadToBucket('inspections', f)).path);
      const afterUrls = []; for (const f of afterFiles) afterUrls.push((await uploadToBucket('inspections', f)).path);
      toast.info('AI is comparing photos...');
      const { inspection } = await api('inspections/compare', { method: 'POST', body: JSON.stringify({ property_id: propertyId, before_urls: beforeUrls, after_urls: afterUrls }) });
      setResult(inspection.ai_report_json);
      toast.success('Inspection report ready!');
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ScanSearch className="h-5 w-5 text-amber-600"/>AI Damage Detector</CardTitle>
        <CardDescription>Upload BEFORE (move-in) and AFTER (move-out) photos. AI flags new damage and estimates deductions.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <Label>Property</Label>
          <Select value={propertyId} onValueChange={setPropertyId}>
            <SelectTrigger><SelectValue placeholder="Select a property"/></SelectTrigger>
            <SelectContent>
              {properties.map(p => <SelectItem key={p.id} value={p.id}>{p.address_line1}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div>
            <Label>BEFORE photos (move-in)</Label>
            <Input type="file" multiple accept="image/*" onChange={(e)=>setBeforeFiles(Array.from(e.target.files||[]))}/>
            {beforeFiles.length > 0 && <p className="text-xs text-slate-500 mt-1">{beforeFiles.length} selected</p>}
          </div>
          <div>
            <Label>AFTER photos (move-out)</Label>
            <Input type="file" multiple accept="image/*" onChange={(e)=>setAfterFiles(Array.from(e.target.files||[]))}/>
            {afterFiles.length > 0 && <p className="text-xs text-slate-500 mt-1">{afterFiles.length} selected</p>}
          </div>
        </div>
        <Button onClick={compare} disabled={loading} className="w-full bg-amber-600 hover:bg-amber-700">
          {loading ? <><Loader2 className="h-4 w-4 animate-spin mr-2"/>Comparing...</> : <><Sparkles className="h-4 w-4 mr-2"/>Detect damage</>}
        </Button>
        {result && <DamageResult data={result}/>}
      </CardContent>
    </Card>
  );
}

function DamageResult({ data }) {
  return (
    <div className="mt-4 space-y-3 border-t pt-4">
      <div className="p-3 rounded-lg bg-amber-50 text-sm text-amber-900">{data.overall_assessment}</div>
      {data.total_estimated_deduction_gbp != null && (
        <div className="flex items-center justify-between p-3 border-2 border-amber-300 rounded-lg">
          <span className="font-semibold">Estimated deposit deduction</span>
          <span className="text-xl font-bold text-amber-700">£{data.total_estimated_deduction_gbp}</span>
        </div>
      )}
      {(data.damages||[]).map((d,i) => (
        <div key={i} className="p-3 border rounded-lg">
          <div className="flex items-center justify-between">
            <span className="font-medium text-slate-900">{d.location} — {d.type}</span>
            <Badge className={d.severity==='severe'?'bg-red-100 text-red-700':d.severity==='moderate'?'bg-orange-100 text-orange-700':'bg-yellow-100 text-yellow-700'}>{d.severity}</Badge>
          </div>
          <p className="text-xs text-slate-600 mt-1">{d.evidence}</p>
          {d.estimated_cost_gbp != null && <p className="text-sm font-medium mt-1">Est. cost: £{d.estimated_cost_gbp}</p>}
        </div>
      ))}
      {data.fair_wear_and_tear?.length > 0 && (
        <div className="p-3 bg-slate-50 rounded-lg">
          <h4 className="text-sm font-semibold mb-1">Fair wear & tear (no deduction)</h4>
          <ul className="text-sm text-slate-600 list-disc pl-4">{data.fair_wear_and_tear.map((x,i)=><li key={i}>{x}</li>)}</ul>
        </div>
      )}
      {data.recommendation && <div className="p-3 bg-blue-50 text-sm text-blue-900 rounded-lg">{data.recommendation}</div>}
    </div>
  );
}

function TenancyDialog({ propertyId, buildingId, onCreated, tenancy = null }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ start_date: '', end_date: '', rent_amount: '', rent_frequency: 'monthly', deposit_amount: '', tenancy_type: 'fixed' });
  const [tenants, setTenants] = useState([{ first_name: '', last_name: '', email: '', is_lead: true }]);
  const [scope, setScope] = useState(buildingId ? 'flat_unit' : 'standalone');
  const [rooms, setRooms] = useState([]);
  const [roomIds, setRoomIds] = useState([]);
  const [loading, setLoading] = useState(false);
  const [invitationResults, setInvitationResults] = useState([]);
  const effectivePropertyId = tenancy?.property_id || propertyId;

  useEffect(() => {
    if (!open) return;
    if (tenancy) {
      setForm({
        start_date: tenancy.start_date || '',
        end_date: tenancy.end_date || '',
        rent_amount: tenancy.rent_amount == null ? '' : String(tenancy.rent_amount),
        rent_frequency: tenancy.rent_frequency || 'monthly',
        deposit_amount: tenancy.deposit_amount == null ? '' : String(tenancy.deposit_amount),
        tenancy_type: tenancy.tenancy_type || 'fixed',
      });
      setTenants(tenancy.draft_occupants?.length ? tenancy.draft_occupants : [{ first_name: '', last_name: '', email: '', is_lead: true }]);
      setScope(tenancy.scope || (buildingId ? 'flat_unit' : 'standalone'));
      setRoomIds(tenancy.draft_room_ids || []);
    } else {
      setForm({ start_date: '', end_date: '', rent_amount: '', rent_frequency: 'monthly', deposit_amount: '', tenancy_type: 'fixed' });
      setTenants([{ first_name: '', last_name: '', email: '', is_lead: true }]);
      setScope(buildingId ? 'flat_unit' : 'standalone');
      setRoomIds([]);
      setInvitationResults([]);
    }
    if (!effectivePropertyId) {
      setRooms([]);
      return;
    }
    (async () => {
      try {
        const result = await api(`rooms?property_id=${encodeURIComponent(effectivePropertyId)}`);
        setRooms(result.rooms || []);
      } catch (error) {
        toast.error(error.message || 'Unable to load rooms');
      }
    })();
  }, [open, effectivePropertyId, tenancy, buildingId]);

  function updateTenant(index, field, value) {
    setTenants((current) => current.map((tenant, tenantIndex) => tenantIndex === index ? { ...tenant, [field]: value } : tenant));
  }

  function setLeadTenant(index) {
    setTenants((current) => current.map((tenant, tenantIndex) => ({ ...tenant, is_lead: tenantIndex === index })));
  }

  async function submit(status) {
    setLoading(true);
    try {
      const payload = {
        ...form,
        status,
        tenants,
        scope,
        room_ids: scope === 'room' ? roomIds : [],
        property_id: scope === 'building' ? null : effectivePropertyId,
        building_id: scope === 'building' || scope === 'flat_unit' ? (tenancy?.building_id || buildingId) : null,
        rent_amount: form.rent_amount === '' ? null : Number(form.rent_amount),
        deposit_amount: form.deposit_amount === '' ? null : Number(form.deposit_amount),
      };
      const result = tenancy
        ? await api(`tenancies/${tenancy.id}`, { method: 'PATCH', body: JSON.stringify(payload) })
        : await api('tenancies', { method: 'POST', body: JSON.stringify(payload) });
      if (status === 'draft') {
        toast.success(tenancy ? 'Draft tenancy saved' : 'Tenancy saved as a draft');
        setOpen(false);
        onCreated();
        return;
      }
      toast.success('Tenancy and invitations created');
      setInvitationResults(result.invitations || []);
      if (result.warning) toast.error(result.warning);
      onCreated();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="outline" size="sm"><Plus className="h-3 w-3 mr-1"/>{tenancy ? 'Edit draft' : 'New tenancy'}</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>{tenancy ? 'Edit draft tenancy' : 'New tenancy'}</DialogTitle></DialogHeader>
        {tenancy && <p className="text-sm text-slate-600">This draft is private to you. Tenants receive no access or invitation until you activate it.</p>}
        <div className="space-y-3">
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <Label>Tenants</Label>
              <Button type="button" variant="outline" size="sm" onClick={() => setTenants((current) => [...current, { first_name: '', last_name: '', email: '', is_lead: false }])}>Add tenant</Button>
            </div>
            {tenants.map((tenant, index) => (
              <div key={index} className="rounded-lg border p-3 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div><Label>First name</Label><Input value={tenant.first_name} onChange={(e) => updateTenant(index, 'first_name', e.target.value)} required /></div>
                  <div><Label>Last name</Label><Input value={tenant.last_name} onChange={(e) => updateTenant(index, 'last_name', e.target.value)} required /></div>
                </div>
                <div><Label>Email address</Label><Input type="email" value={tenant.email} onChange={(e) => updateTenant(index, 'email', e.target.value)} required /></div>
                <div className="flex items-center justify-between gap-3">
                  <label className="flex items-center gap-2 text-sm"><input type="radio" name="leadTenant" checked={tenant.is_lead} onChange={() => setLeadTenant(index)} /> Lead tenant</label>
                  {tenants.length > 1 && <Button type="button" variant="ghost" size="sm" onClick={() => setTenants((current) => current.filter((_, tenantIndex) => tenantIndex !== index))}>Remove</Button>}
                </div>
              </div>
            ))}
          </div>
          <div>
            <Label>Tenancy scope</Label>
            <Select value={scope} onValueChange={setScope}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {!buildingId && effectivePropertyId && <SelectItem value="standalone">Standalone property</SelectItem>}
                {buildingId && effectivePropertyId && <SelectItem value="flat_unit">Individual flat/unit</SelectItem>}
                {buildingId && <SelectItem value="building">Whole building</SelectItem>}
                {effectivePropertyId && <SelectItem value="room">Individual room</SelectItem>}
              </SelectContent>
            </Select>
          </div>
          {scope === 'room' && (
            <div className="space-y-2">
              <Label>Assigned room</Label>
              {rooms.length === 0 ? (
                <p className="text-sm text-slate-500">No rooms configured for this property.</p>
              ) : rooms.map((room) => (
                <label key={room.id} className="flex items-center justify-between rounded-lg border p-3 text-sm">
                  <span>{room.name} — {room.status}</span>
                  <input
                    type="checkbox"
                    checked={roomIds.includes(room.id)}
                    disabled={room.status === 'unavailable' || room.status === 'occupied'}
                    onChange={(event) => setRoomIds((current) => event.target.checked ? [...current, room.id] : current.filter((id) => id !== room.id))}
                  />
                </label>
              ))}
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            <div><Label>Start date</Label><Input type="date" value={form.start_date} onChange={(e)=>setForm({...form,start_date:e.target.value})}/></div>
            <div><Label>End date</Label><Input type="date" value={form.end_date} onChange={(e)=>setForm({...form,end_date:e.target.value})}/></div>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div><Label>Rent (£)</Label><Input type="number" value={form.rent_amount} onChange={(e)=>setForm({...form,rent_amount:e.target.value})}/></div>
            <div><Label>Deposit (£)</Label><Input type="number" value={form.deposit_amount} onChange={(e)=>setForm({...form,deposit_amount:e.target.value})}/></div>
          </div>
          <div>
            <Label>Tenancy type</Label>
            <Select value={form.tenancy_type} onValueChange={(value) => setForm({ ...form, tenancy_type: value })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="fixed">Fixed term</SelectItem>
                <SelectItem value="periodic">Periodic</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        {invitationResults.length > 0 && (
          <div className="mt-4 space-y-3">
            <div className="text-sm font-semibold text-slate-900">Invitation results</div>
            {invitationResults.map((invitation) => (
              <div key={invitation.id} className="rounded-lg border p-3 space-y-2">
                <div className="text-sm font-medium">{invitation.tenant_name}</div>
                <div className="text-xs text-slate-600 break-all">{invitation.email}</div>
                <div className="flex flex-wrap gap-2 text-xs">
                  <Badge variant="outline">Status: {invitation.status}</Badge>
                  <Badge variant="outline">Email: {invitation.email_status}</Badge>
                </div>
                {invitation.email_error && <p className="text-xs text-red-600">{invitation.email_error}</p>}
                <p className="text-xs text-slate-500">Expires: {new Date(invitation.expires_at).toLocaleString()}</p>
                <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(invitation.invite_link);
                      toast.success('Invitation link copied');
                    } catch {
                      toast.error('Could not copy the invitation link');
                    }
                  }}><Copy className="h-3 w-3 mr-1"/>Copy Invitation Link</Button>
                  {invitation.status === 'pending' && (
                    <Button type="button" size="sm" variant="outline" onClick={async () => {
                      try {
                        const result = await api(`invitations/${invitation.id}/resend`, { method: 'POST' });
                        setInvitationResults((current) => current.map((item) => item.id === invitation.id ? { ...item, status: 'pending', email_status: result.email_status, invite_link: result.invite_link, email_error: null } : item));
                        toast.success('Invitation resent');
                      } catch (error) { toast.error(error.message); }
                    }}><Mail className="h-3 w-3 mr-1"/>Resend Invitation</Button>
                  )}
                  {invitation.status === 'pending' && (
                    <Button type="button" size="sm" variant="outline" onClick={async () => {
                      try {
                        await api(`invitations/${invitation.id}/revoke`, { method: 'POST' });
                        setInvitationResults((current) => current.map((item) => item.id === invitation.id ? { ...item, status: 'revoked' } : item));
                        toast.success('Invitation revoked');
                      } catch (error) { toast.error(error.message); }
                    }}><X className="h-3 w-3 mr-1"/>Revoke Invitation</Button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => submit('draft')} disabled={loading}>
            {loading ? <Loader2 className="h-4 w-4 animate-spin"/> : tenancy ? 'Save draft' : 'Save as draft'}
          </Button>
          {!tenancy && <Button type="button" onClick={() => submit('active')} disabled={loading} className="bg-brand-500 hover:bg-brand-600">
            {loading ? <Loader2 className="h-4 w-4 animate-spin"/> : 'Create & invite'}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BuildingAndRoomManager({ api, properties, onChanged }) {
  const [buildings, setBuildings] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [buildingForm, setBuildingForm] = useState({ name: '', address_line1: '', city: '', postcode: '', floor_count: '', shared_facilities: '' });
  const [roomForm, setRoomForm] = useState({ property_id: '', name: '', room_type: '', rent_amount: '' });
  const [unitForm, setUnitForm] = useState({ building_id: '', unit_name: '', address_line1: '', bedrooms: '', bathrooms: '', floor_count: '' });
  const [communalAreas, setCommunalAreas] = useState([]);
  const [communalForm, setCommunalForm] = useState({ scope: 'building', building_id: '', property_id: '', name: '', area_type: '', description: '' });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [buildingResult, roomResult, communalResult] = await Promise.all([
        api('buildings'),
        api('rooms'),
        api('communal-areas'),
      ]);
      setBuildings(buildingResult.buildings || []);
      setRooms(roomResult.rooms || []);
      setCommunalAreas(communalResult.communal_areas || []);
    } catch (error) {
      toast.error(error.message || 'Unable to load building and room configuration');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  async function createBuilding() {
    if (!buildingForm.name || !buildingForm.address_line1) {
      toast.error('Building name and address are required');
      return;
    }
    try {
      await api('buildings', {
        method: 'POST',
        body: JSON.stringify({
          name: buildingForm.name,
          address_line1: buildingForm.address_line1,
          city: buildingForm.city,
          postcode: buildingForm.postcode,
          floor_count: buildingForm.floor_count === '' ? null : Number(buildingForm.floor_count),
          shared_facilities: buildingForm.shared_facilities
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
        }),
      });
      toast.success('Building created');
      setBuildingForm({ name: '', address_line1: '', city: '', postcode: '', floor_count: '', shared_facilities: '' });
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function editBuilding(building) {
    const name = window.prompt('Building name', building.name || '');
    if (name === null) return;
    const addressLine1 = window.prompt('Building address', building.address_line1 || '');
    if (addressLine1 === null) return;
    try {
      await api(`buildings/${building.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim(), address_line1: addressLine1.trim() }),
      });
      toast.success('Building updated');
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function archiveBuilding(building) {
    if (!window.confirm(`Archive ${building.name || building.address_line1}? Historical records will be preserved.`)) return;
    try {
      await api(`buildings/${building.id}`, { method: 'DELETE' });
      toast.success('Building archived');
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function createUnit() {
    if (!unitForm.building_id || !unitForm.unit_name) {
      toast.error('Building and unit name are required');
      return;
    }
    try {
      await api('properties', {
        method: 'POST',
        body: JSON.stringify({
          building_id: unitForm.building_id,
          name: unitForm.unit_name,
          unit_name: unitForm.unit_name,
          management_mode: 'building_unit',
          property_type: 'flat_unit',
          address_line1: unitForm.address_line1 || unitForm.unit_name,
          bedrooms: unitForm.bedrooms === '' ? null : Number(unitForm.bedrooms),
          bathrooms: unitForm.bathrooms === '' ? null : Number(unitForm.bathrooms),
          floor_count: unitForm.floor_count === '' ? null : Number(unitForm.floor_count),
        }),
      });
      toast.success('Flat/unit created');
      setUnitForm({ building_id: '', unit_name: '', address_line1: '', bedrooms: '', bathrooms: '', floor_count: '' });
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function createCommunalArea() {
    const parentId = communalForm.scope === 'building' ? communalForm.building_id : communalForm.property_id;
    if (!parentId || !communalForm.name.trim()) {
      toast.error('Choose a parent and enter a communal area name');
      return;
    }
    try {
      await api('communal-areas', {
        method: 'POST',
        body: JSON.stringify({
          name: communalForm.name.trim(),
          area_type: communalForm.area_type,
          description: communalForm.description,
          ...(communalForm.scope === 'building'
            ? { building_id: communalForm.building_id }
            : { property_id: communalForm.property_id }),
        }),
      });
      toast.success('Communal area created');
      setCommunalForm({ scope: 'building', building_id: '', property_id: '', name: '', area_type: '', description: '' });
      load();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function createRoom() {
    if (!roomForm.property_id || !roomForm.name) {
      toast.error('Unit/property and room name are required');
      return;
    }
    try {
      await api('rooms', {
        method: 'POST',
        body: JSON.stringify({
          property_id: roomForm.property_id,
          name: roomForm.name,
          room_type: roomForm.room_type,
          rent_amount: roomForm.rent_amount === '' ? null : Number(roomForm.rent_amount),
        }),
      });
      toast.success('Room created');
      setRoomForm({ property_id: '', name: '', room_type: '', rent_amount: '' });
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function archiveRoom(roomId) {
    if (!window.confirm('Archive this room? Historical records will be preserved.')) return;
    try {
      await api(`rooms/${roomId}`, { method: 'DELETE' });
      toast.success('Room archived');
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  async function editRoom(room) {
    const name = window.prompt('Room name', room.name || '');
    if (name === null) return;
    const roomType = window.prompt('Room type', room.room_type || '');
    if (roomType === null) return;
    if (!name.trim()) {
      toast.error('Room name is required');
      return;
    }
    try {
      await api(`rooms/${room.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ name: name.trim(), room_type: roomType.trim() || null }),
      });
      toast.success('Room updated');
      load();
      onChanged();
    } catch (error) {
      toast.error(error.message);
    }
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader><CardTitle>Add building</CardTitle><CardDescription>Manage whole buildings and building-level tenancies.</CardDescription></CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <div><Label>Building name</Label><Input value={buildingForm.name} onChange={(event) => setBuildingForm({ ...buildingForm, name: event.target.value })}/></div>
          <div><Label>Address</Label><Input value={buildingForm.address_line1} onChange={(event) => setBuildingForm({ ...buildingForm, address_line1: event.target.value })}/></div>
          <div><Label>City</Label><Input value={buildingForm.city} onChange={(event) => setBuildingForm({ ...buildingForm, city: event.target.value })}/></div>
          <div><Label>Postcode</Label><Input value={buildingForm.postcode} onChange={(event) => setBuildingForm({ ...buildingForm, postcode: event.target.value })}/></div>
          <div><Label>Floors</Label><Input type="number" min="0" value={buildingForm.floor_count} onChange={(event) => setBuildingForm({ ...buildingForm, floor_count: event.target.value })}/></div>
          <div><Label>Communal facilities</Label><Input value={buildingForm.shared_facilities} onChange={(event) => setBuildingForm({ ...buildingForm, shared_facilities: event.target.value })} placeholder="Laundry, garden, bike store"/></div>
          <div className="md:col-span-2"><Button onClick={createBuilding} disabled={loading} className="bg-brand-500 hover:bg-brand-600 text-white">Create building</Button></div>
        </CardContent>
      </Card>
      {buildings.length > 0 && (
        <Card>
          <CardHeader><CardTitle>Buildings</CardTitle><CardDescription>Edit or archive buildings after active tenancies are ended.</CardDescription></CardHeader>
          <CardContent className="space-y-2">
            {buildings.map((building) => {
              const units = properties.filter((property) => property.building_id === building.id);
              const areas = communalAreas.filter((area) => area.building_id === building.id);
              return (
                <div key={building.id} className="rounded border p-3 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div><strong>{building.name || building.address_line1}</strong>{building.address_line1 ? ` · ${building.address_line1}` : ''}</div>
                    <div className="flex gap-2">
                      <Button size="sm" variant="outline" onClick={() => editBuilding(building)}>Edit</Button>
                      <Button size="sm" variant="destructive" onClick={() => archiveBuilding(building)}>Archive</Button>
                    </div>
                  </div>
                  <div className="mt-3 space-y-2 border-l-2 pl-3">
                    <div className="font-medium">Flats / units ({units.length})</div>
                    {units.length === 0 ? <p className="text-xs text-slate-500">No active units yet.</p> : units.map((unit) => (
                      <div key={unit.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-50 p-2 dark:bg-slate-900">
                        <div>
                          <span className="font-medium">{unit.unit_name || unit.name || unit.address_line1}</span>
                          <span className="ml-2 text-xs text-slate-500">Unit of this building</span>
                          {hasDuplicateUnitLabel(units, unit.unit_name || unit.name, unit.id) && <div className="text-xs text-amber-700">Duplicate unit label — review records before applying the integrity migration.</div>}
                        </div>
                        <PropertyEditDialog property={unit} onSaved={() => { load(); onChanged(); }}/>
                      </div>
                    ))}
                    <div className="font-medium pt-1">Communal areas</div>
                    {areas.length === 0 ? <p className="text-xs text-slate-500">No communal areas.</p> : areas.map((area) => (
                      <div key={area.id} className="text-xs text-slate-600 dark:text-slate-300">{area.name}{area.area_type ? ` · ${area.area_type}` : ''}</div>
                    ))}
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      )}
      <Card>
        <CardHeader><CardTitle>Add flat/unit</CardTitle><CardDescription>Create an individual flat or unit inside a building.</CardDescription></CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-3">
          <div><Label>Building</Label><Select value={unitForm.building_id} onValueChange={(value) => setUnitForm({ ...unitForm, building_id: value })}><SelectTrigger><SelectValue placeholder="Select building"/></SelectTrigger><SelectContent>{buildings.map((building) => <SelectItem key={building.id} value={building.id}>{building.name || building.address_line1}</SelectItem>)}</SelectContent></Select></div>
          <div><Label>Unit name</Label><Input value={unitForm.unit_name} onChange={(event) => setUnitForm({ ...unitForm, unit_name: event.target.value })} placeholder="Flat 1"/></div>
          <div><Label>Address</Label><Input value={unitForm.address_line1} onChange={(event) => setUnitForm({ ...unitForm, address_line1: event.target.value })}/></div>
          <div><Label>Bedrooms</Label><Input type="number" min="0" value={unitForm.bedrooms} onChange={(event) => setUnitForm({ ...unitForm, bedrooms: event.target.value })}/></div>
          <div><Label>Bathrooms</Label><Input type="number" min="0" value={unitForm.bathrooms} onChange={(event) => setUnitForm({ ...unitForm, bathrooms: event.target.value })}/></div>
          <div><Label>Floors</Label><Input type="number" min="0" value={unitForm.floor_count} onChange={(event) => setUnitForm({ ...unitForm, floor_count: event.target.value })}/></div>
          <div className="md:col-span-3"><Button onClick={createUnit} className="bg-brand-500 hover:bg-brand-600 text-white">Create flat/unit</Button></div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Add communal area</CardTitle><CardDescription>Create shared building or property facilities.</CardDescription></CardHeader>
        <CardContent className="grid gap-3 md:grid-cols-2">
          <div><Label>Area belongs to</Label><Select value={communalForm.scope} onValueChange={(scope) => setCommunalForm({ ...communalForm, scope, building_id: '', property_id: '' })}><SelectTrigger><SelectValue/></SelectTrigger><SelectContent><SelectItem value="building">Building</SelectItem><SelectItem value="property">Standalone property</SelectItem></SelectContent></Select></div>
          {communalForm.scope === 'building'
            ? <div><Label>Building</Label><Select value={communalForm.building_id} onValueChange={(value) => setCommunalForm({ ...communalForm, building_id: value })}><SelectTrigger><SelectValue placeholder="Select building"/></SelectTrigger><SelectContent>{buildings.map((building) => <SelectItem key={building.id} value={building.id}>{building.name || building.address_line1}</SelectItem>)}</SelectContent></Select></div>
            : <div><Label>Standalone property</Label><Select value={communalForm.property_id} onValueChange={(value) => setCommunalForm({ ...communalForm, property_id: value })}><SelectTrigger><SelectValue placeholder="Select property"/></SelectTrigger><SelectContent>{properties.filter((property) => !property.building_id).map((property) => <SelectItem key={property.id} value={property.id}>{property.name || property.address_line1}</SelectItem>)}</SelectContent></Select></div>}
          <div><Label>Area name</Label><Input value={communalForm.name} onChange={(event) => setCommunalForm({ ...communalForm, name: event.target.value })} placeholder="Laundry room"/></div>
          <div><Label>Area type</Label><Input value={communalForm.area_type} onChange={(event) => setCommunalForm({ ...communalForm, area_type: event.target.value })} placeholder="Laundry, garden, gym"/></div>
          <div><Label>Description</Label><Input value={communalForm.description} onChange={(event) => setCommunalForm({ ...communalForm, description: event.target.value })}/></div>
          <div className="md:col-span-2"><Button onClick={createCommunalArea} className="bg-brand-500 hover:bg-brand-600 text-white">Create communal area</Button></div>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><CardTitle>Rooms</CardTitle><CardDescription>Add lettable rooms to a standalone property or building unit.</CardDescription></CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-3 md:grid-cols-4">
            <div><Label>Property/unit</Label><Select value={roomForm.property_id} onValueChange={(value) => setRoomForm({ ...roomForm, property_id: value })}><SelectTrigger><SelectValue placeholder="Select"/></SelectTrigger><SelectContent>{properties.map((property) => <SelectItem key={property.id} value={property.id}>{property.building?.name ? `${property.building.name} · ` : ''}{property.unit_name || property.name || property.address_line1}</SelectItem>)}</SelectContent></Select></div>
            <div><Label>Room name</Label><Input value={roomForm.name} onChange={(event) => setRoomForm({ ...roomForm, name: event.target.value })}/></div>
            <div><Label>Room type</Label><Input value={roomForm.room_type} onChange={(event) => setRoomForm({ ...roomForm, room_type: event.target.value })} placeholder="Double, ensuite"/></div>
            <div><Label>Rent (£)</Label><Input type="number" min="0" value={roomForm.rent_amount} onChange={(event) => setRoomForm({ ...roomForm, rent_amount: event.target.value })}/></div>
          </div>
          <Button onClick={createRoom} className="bg-brand-500 hover:bg-brand-600 text-white">Create room</Button>
          {loading ? <div className="text-sm text-slate-500">Loading rooms...</div> : rooms.length === 0 ? <p className="text-sm text-slate-500">No rooms configured.</p> : (
            <div className="space-y-2">{rooms.map((room) => (
              <div key={room.id} className="flex items-center justify-between rounded border p-3 text-sm">
                <div><strong>{room.name}</strong>{room.room_type ? ` · ${room.room_type}` : ''} · {room.status}<div className="text-xs text-slate-500">{properties.find((property) => property.id === room.property_id)?.unit_name || properties.find((property) => property.id === room.property_id)?.name || 'Property'}</div></div>
                <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => editRoom(room)}>Edit</Button><Button size="sm" variant="outline" onClick={() => archiveRoom(room.id)}><Trash2 className="mr-1 h-3 w-3"/>Archive</Button></div>
              </div>
            ))}</div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function RemovePropertyDialog({ properties, onRemoved }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [selectedId, setSelectedId] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [blockers, setBlockers] = useState(null);
  const [loading, setLoading] = useState(false);

  const selected = properties.find((property) => property.id === selectedId);

  async function removeProperty() {
    if (!selectedId || !confirmed) return;
    setLoading(true);
    try {
      await api(`properties/${selectedId}`, { method: 'DELETE' });
      toast.success('Property archived safely');
      setOpen(false); setSelectedId(''); setConfirmed(false); setBlockers(null); onRemoved();
    } catch (error) {
      try {
        const body = JSON.parse(error.message);
        setBlockers(body.blockers || null);
      } catch {
        if (/active tenancies|occupants|room assignments/i.test(error.message)) {
          setBlockers({ protection: error.message });
        }
      }
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={(value) => { setOpen(value); if (!value) { setConfirmed(false); setBlockers(null); } }}>
      <DialogTrigger asChild><Button variant="destructive" size="sm" type="button"><Trash2 className="h-4 w-4 mr-1"/>Remove Property</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>Remove property</DialogTitle></DialogHeader>
        <div className="space-y-4">
          <div>
            <Label>Select property</Label>
            <Select value={selectedId} onValueChange={(value) => { setSelectedId(value); setConfirmed(false); setBlockers(null); }}>
              <SelectTrigger><SelectValue placeholder="Choose a property"/></SelectTrigger>
              <SelectContent>{properties.map((property) => <SelectItem key={property.id} value={property.id}>{property.name || property.address_line1}{property.building_id ? ' · Building flat/unit' : ' · Standalone property'}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          {selected && (
            <div className="rounded-lg border p-3 text-sm space-y-2">
              <div className="font-semibold">{selected.name || selected.address_line1}</div>
              <div className="text-slate-600">{[selected.address_line1, selected.city, selected.postcode].filter(Boolean).join(', ')}</div>
              <p className="text-xs text-slate-500">This archives the property from active lists. Historical tenancy, document and evidence records are preserved. Active tenancies, occupants or room assignments must be resolved first.</p>
              <label className="flex items-start gap-2 text-sm">
                <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                <span>I understand this will archive <strong>{selected.name || selected.address_line1}</strong>.</span>
              </label>
            </div>
          )}
          {blockers && <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900"><strong>Removal blocked.</strong><pre className="mt-2 whitespace-pre-wrap font-sans">{typeof blockers === 'string' ? blockers : JSON.stringify(blockers, null, 2)}</pre></div>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
          <Button variant="destructive" disabled={!selectedId || !confirmed || loading} onClick={removeProperty}>{loading ? <Loader2 className="h-4 w-4 animate-spin"/> : 'Confirm removal'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const navigableNotificationTypes = new Set([
  'message_received',
  'payment_evidence_submitted',
  'payment_status_updated',
  'deposit_transaction_recorded',
  'maintenance_request_created',
  'maintenance_status_updated',
  'document_submitted',
  'document_shared',
  'document_replacement_submitted',
  'document_review_updated',
  'inventory_shared',
  'inventory_acknowledged',
  'agreement_issued',
  'agreement_tenant_signed',
  'agreement_declined',
  'agreement_countersigned',
  'agreement_completed',
  'inspection_scheduled',
  'tenant_invitation_created',
  'tenant_invitation_accepted',
  'application_status_updated',
  'property_archived',
  'compliance_expiry_reminder',
]);

function NotificationsTab({ api, onNavigate, role }) {
  const [notifications, setNotifications] = useState([]);
  const [loading, setLoading] = useState(true);
  const load = useCallback(async () => {
    try { const result = await api('notifications'); setNotifications(result.notifications || []); }
    catch (error) { toast.error(error.message); }
    finally { setLoading(false); }
  }, [api]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    let channel = null;
    (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user?.id) return;
      channel = supabase.channel(`notifications-${session.user.id}`)
        .on('postgres_changes', {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${session.user.id}`,
        }, () => load())
        .subscribe();
    })();
    const timer = setInterval(load, 30000);
    return () => {
      clearInterval(timer);
      if (channel) supabase.removeChannel(channel);
    };
  }, [load]);
  async function markRead(notificationId, read) {
    try {
      await api(`notifications/${notificationId}`, { method: 'PATCH', body: JSON.stringify({ read }) });
      await load();
    } catch (error) {
      toast.error(error.message || 'Unable to update notification');
    }
  }
  async function openNotification(item) {
    const section = item.data?.section;
    const tabByType = {
      message_received: 'chat',
      payment_evidence_submitted: 'rent-ledger',
      payment_status_updated: 'rent-ledger',
      deposit_transaction_recorded: 'rent-ledger',
      maintenance_request_created: 'maintenance',
      maintenance_status_updated: 'maintenance',
      document_submitted: 'documents',
      document_shared: 'documents',
      document_replacement_submitted: 'documents',
      document_review_updated: 'documents',
      inventory_shared: role === 'tenant' ? 'tenant-inventory' : 'inventory',
      inventory_acknowledged: role === 'landlord' ? 'inventory' : 'tenant-inventory',
      agreement_issued: role === 'tenant' ? 'tenant-tenancy' : 'contract',
      agreement_tenant_signed: role === 'landlord' ? 'contract' : 'tenant-tenancy',
      agreement_declined: role === 'landlord' ? 'contract' : 'tenant-tenancy',
      agreement_countersigned: role === 'tenant' ? 'tenant-tenancy' : 'contract',
      agreement_completed: role === 'tenant' ? 'tenant-tenancy' : 'contract',
      inspection_scheduled: 'properties',
      tenant_invitation_created: 'tenancies',
      tenant_invitation_accepted: role === 'landlord' ? 'tenancies' : 'tenant-tenancy',
      application_status_updated: role === 'landlord' ? 'applications' : 'properties',
      property_archived: 'properties',
      compliance_expiry_reminder: 'compliance',
    };
    const destination = section === 'chat' ? 'chat' : tabByType[item.type];
    if (!destination) return;
    try {
      if (!item.read_at) {
        await api(`notifications/${item.id}`, { method: 'PATCH', body: JSON.stringify({ read: true }) });
        setNotifications((current) => current.map((notification) => notification.id === item.id
          ? { ...notification, read_at: new Date().toISOString() }
          : notification));
      }
      onNavigate?.(destination, item);
    } catch (error) {
      toast.error(error.message || 'Unable to open notification');
    }
  }
  return <Card><CardHeader><CardTitle className="flex items-center gap-2"><Bell className="h-5 w-5"/>Notifications</CardTitle></CardHeader><CardContent>
    {loading ? <Loader2 className="h-5 w-5 animate-spin"/> : notifications.length === 0 ? <p className="text-sm text-slate-500">No notifications.</p> : <div className="space-y-2">{notifications.map((item) => <div key={item.id} className={`rounded-lg border p-3 text-sm ${item.read_at ? 'opacity-70' : 'border-brand-300'}`}><div className="font-medium">{item.message}</div><div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500"><span>{item.type} · {item.sent_at ? new Date(item.sent_at).toLocaleString() : ''}</span><div className="flex gap-1">{navigableNotificationTypes.has(item.type) && <Button size="sm" variant="outline" onClick={() => openNotification(item)}>Open</Button>}<Button size="sm" variant="ghost" onClick={() => markRead(item.id, !item.read_at)}>{item.read_at ? 'Mark unread' : 'Mark read'}</Button></div></div></div>)}</div>}
  </CardContent></Card>;
}

function PropertyCard({ property, onChanged, loc, profile, duplicateUnitLabel = false }) {
  const [detail, setDetail] = useState(null);
  const [invitations, setInvitations] = useState([]);
  const load = useCallback(async () => {
    try {
      const r = await api(`properties/${property.id}`);
      setDetail(r);
      if (profile?.role === 'landlord') {
        const invitationResult = await api(`invitations?property_id=${encodeURIComponent(property.id)}`);
        setInvitations(invitationResult.invitations || []);
      }
    } catch(e){ toast.error(e.message); }
  }, [property.id, profile?.role]);
  useEffect(() => { load(); }, [load]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{property.name || property.address_line1}</CardTitle>
        <CardDescription>{[property.address_line1, property.city, property.postcode].filter(Boolean).join(' · ')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {duplicateUnitLabel && <p className="text-xs text-amber-700">Duplicate unit label in this building. Review which record to keep; records are not automatically merged.</p>}
        <div className="flex flex-wrap gap-2 text-xs">
          <Badge variant="outline">{detail?.tenancies?.length || 0} tenancies</Badge>
          <Badge variant="outline">{detail?.inventories?.length || 0} inventories</Badge>
          <Badge variant="outline">{detail?.contracts?.length || 0} contracts</Badge>
          <Badge variant="outline">{detail?.issues?.length || 0} issues</Badge>
        </div>
        {detail?.property?.photo_urls?.length > 0 ? (
          <div className="grid grid-cols-2 gap-2">
            {detail.property.photo_urls.map((url, index) => (
              <img key={index} src={url} alt={`Property ${index + 1}`} onClick={() => window.open(url, '_blank', 'noopener,noreferrer')} className="h-24 w-full cursor-zoom-in rounded-lg border bg-slate-100 object-contain" />
            ))}
          </div>
        ) : (
          <div className="text-sm text-slate-500">No property photos yet.</div>
        )}
        <div className="flex flex-wrap gap-2">
          {profile?.role === 'landlord' ? <PropertyEditDialog property={property} onSaved={() => { load(); onChanged(); }} /> : null}
          {profile?.role === 'landlord' ? <PropertyPhotosDialog property={property} detail={detail} onSaved={() => { load(); onChanged(); }} /> : null}
          {profile?.role === 'landlord' ? <TenancyDialog propertyId={property.id} buildingId={property.building_id} onCreated={()=>{load(); onChanged();}}/> : null}
        </div>
        {profile?.role === 'landlord' && invitations.length > 0 && (
          <div className="space-y-2">
            <div className="text-sm font-semibold text-slate-900">Tenant invitations</div>
            {invitations.map((invitation) => (
              <div key={invitation.id} className="rounded-lg border p-3 text-xs space-y-1">
                <div className="font-medium text-sm">{invitation.tenant_name}</div>
                <div className="break-all text-slate-600">{invitation.email}</div>
                {invitation.rooms?.length > 0 && <div>Room: {invitation.rooms.map((room) => room.name).join(', ')}</div>}
                <div className="flex flex-wrap gap-2 pt-1">
                  <Badge variant="outline">Status: {invitation.status}</Badge>
                  <Badge variant="outline">Email: {invitation.email_status}</Badge>
                </div>
                {invitation.email_error && <div className="text-red-600">{invitation.email_error}</div>}
                <div className="text-slate-500">Expires: {new Date(invitation.expires_at).toLocaleString()}</div>
                {invitation.status === 'pending' && (
                  <div className="flex flex-wrap gap-2 pt-2">
                    <Button size="sm" variant="outline" onClick={async () => {
                      try {
                        await api(`invitations/${invitation.id}/resend`, { method: 'POST' });
                        toast.success('Invitation resent');
                        load();
                      } catch (error) { toast.error(error.message); }
                    }}><Mail className="h-3 w-3 mr-1"/>Resend</Button>
                    <Button size="sm" variant="outline" onClick={async () => {
                      try {
                        await api(`invitations/${invitation.id}/revoke`, { method: 'POST' });
                        toast.success('Invitation revoked');
                        load();
                      } catch (error) { toast.error(error.message); }
                    }}><X className="h-3 w-3 mr-1"/>Revoke</Button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
        {detail?.tenancies?.length > 0 && (
          <div className="text-xs text-slate-600 dark:text-slate-400 space-y-2">
            {detail.tenancies.map(t => (
              <div key={t.id} className="flex flex-col gap-2 rounded border p-3 sm:flex-row sm:items-center sm:justify-between">
                <div>
                  <div className="font-medium">Tenant: {t.tenant_email || '—'}</div>
                  <div>{formatCurrency(t.rent_amount, loc?.currency || 'GBP', loc?.locale)}/{t.rent_frequency}</div>
                </div>
                {profile?.role === 'landlord' && (
                  <Button variant="outline" size="sm" onClick={async () => {
                    if (!confirm('Remove this tenant from the tenancy?')) return;
                    try {
                      await api(`tenancies/${t.id}`, { method: 'DELETE' });
                      toast.success('Tenant removed');
                      load();
                      onChanged();
                    } catch (error) {
                      toast.error(error.message || 'Unable to remove tenant');
                    }
                  }}>
                    <Trash2 className="h-4 w-4 text-slate-400"/>Remove
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ComplianceTab({ api, properties }) {
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ property_id: '', building_id: '', type: 'Gas Safety Certificate', issue_date: '', expiry_date: '', document_status: 'unverified', shared_with_tenant: false });
  const [saving, setSaving] = useState(false);
  const [complianceFile, setComplianceFile] = useState(null);
  const [buildings, setBuildings] = useState([]);

  const load = useCallback(async () => {
    try {
      const [complianceResult, buildingResult] = await Promise.all([
        api('compliance'),
        api('buildings'),
      ]);
      setItems(complianceResult.compliance || []);
      setBuildings(buildingResult.buildings || []);
    } catch (e) { toast.error(e.message); }
    setLoading(false);
  }, [api]);
  useEffect(() => { load(); }, [load]);

  async function add() {
    if ((!form.property_id && !form.building_id) || !form.expiry_date) { toast.error('Property or building and expiry date required'); return; }
    setSaving(true);
    try {
      const file_path = complianceFile ? (await uploadToBucket('documents', complianceFile)).path : null;
      await api('compliance', { method: 'POST', body: JSON.stringify({ ...form, file_path }) });
      toast.success('Compliance item added');
      setOpen(false); setForm({ property_id: '', building_id: '', type: 'Gas Safety Certificate', issue_date: '', expiry_date: '', document_status: 'unverified', shared_with_tenant: false });
      setComplianceFile(null);
      load();
    } catch (e) { toast.error(e.message); } finally { setSaving(false); }
  }

  async function remove(id) {
    try { await api(`compliance/${id}`, { method: 'DELETE' }); toast.success('Removed'); load(); }
    catch (e) { toast.error(e.message); }
  }

  function daysUntil(d) {
    if (!d) return null;
    const diff = Math.ceil((new Date(d) - new Date()) / (1000 * 60 * 60 * 24));
    return diff;
  }
  function urgency(days) {
    if (days == null) return 'bg-slate-100 text-slate-700';
    if (days < 0) return 'bg-red-100 text-red-700';
    if (days < 30) return 'bg-orange-100 text-orange-700';
    if (days < 90) return 'bg-yellow-100 text-yellow-700';
    return 'bg-green-100 text-green-700';
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-rose-600"/>Compliance Tracker</CardTitle>
          <CardDescription>Gas, EPC, EICR, deposit protection — never miss an expiry.</CardDescription>
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button className="bg-rose-600 hover:bg-rose-700"><Plus className="h-4 w-4 mr-2"/>Add item</Button></DialogTrigger>
          <DialogContent>
            <DialogHeader><DialogTitle>Add compliance item</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Property</Label>
                <Select value={form.property_id} onValueChange={(v)=>setForm({...form,property_id:v,building_id:''})}>
                  <SelectTrigger><SelectValue placeholder="Select property"/></SelectTrigger>
                  <SelectContent>{properties.map(p=><SelectItem key={p.id} value={p.id}>{p.address_line1}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div>
                <Label>Or building-wide scope</Label>
                <Select value={form.building_id} onValueChange={(v)=>setForm({...form,building_id:v,property_id:''})}>
                  <SelectTrigger><SelectValue placeholder="Select building"/></SelectTrigger>
                  <SelectContent>{buildings.map(building=><SelectItem key={building.id} value={building.id}>{building.name || building.address_line1}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div>
                <Label>Type</Label>
                <Select value={form.type} onValueChange={(v)=>setForm({...form,type:v})}>
                  <SelectTrigger><SelectValue/></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Gas Safety Certificate">Gas Safety Certificate (CP12)</SelectItem>
                    <SelectItem value="EPC">Energy Performance Certificate (EPC)</SelectItem>
                    <SelectItem value="EICR">Electrical Installation (EICR)</SelectItem>
                    <SelectItem value="PAT Testing">PAT Testing</SelectItem>
                    <SelectItem value="Deposit Protection">Deposit Protection</SelectItem>
                    <SelectItem value="Landlord Insurance">Landlord Insurance</SelectItem>
                    <SelectItem value="Selective Licensing">Selective Licensing</SelectItem>
                    <SelectItem value="Other">Other</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div><Label>Issue date</Label><Input type="date" value={form.issue_date} onChange={(e)=>setForm({...form,issue_date:e.target.value})}/></div>
                <div><Label>Expiry date</Label><Input type="date" value={form.expiry_date} onChange={(e)=>setForm({...form,expiry_date:e.target.value})}/></div>
              </div>
              <div><Label>Compliance document</Label><Input type="file" accept="application/pdf,image/*" onChange={(event)=>setComplianceFile(event.target.files?.[0] || null)}/></div>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.shared_with_tenant} onChange={(event)=>setForm({...form,shared_with_tenant:event.target.checked})}/> Share with linked tenants</label>
            </div>
            <DialogFooter><Button onClick={add} disabled={saving} className="bg-rose-600 hover:bg-rose-700">{saving?<Loader2 className="h-4 w-4 animate-spin"/>:'Add'}</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent>
        {loading ? <div className="flex items-center justify-center py-8 text-slate-500"><Loader2 className="h-5 w-5 animate-spin mr-2"/>Loading...</div>
          : items.length === 0 ? <div className="text-center py-8 text-slate-500"><Calendar className="h-12 w-12 mx-auto mb-2 text-slate-300"/>No compliance items yet.</div>
          : <div className="space-y-2">{items.map(it => {
              const d = daysUntil(it.expiry_date);
              return (
                <div key={it.id} className="flex items-center justify-between p-3 border rounded-lg">
                  <div>
                    <div className="font-medium text-slate-900">{it.type}</div>
                    <div className="text-xs text-slate-500">{it.properties?.address_line1} {it.properties?.postcode && `· ${it.properties.postcode}`}</div>
                  </div>
                  <div className="flex items-center gap-3">
                    <div className="text-right">
                      <div className="text-sm text-slate-600">{it.expiry_date}</div>
                      <Badge className={urgency(d)}>{d != null ? (d < 0 ? `${Math.abs(d)}d overdue` : `in ${d}d`) : 'no date'}</Badge>
                    </div>
                    <Button variant="ghost" size="sm" onClick={()=>remove(it.id)}><Trash2 className="h-4 w-4 text-slate-400"/></Button>
                  </div>
                </div>
              );
            })}</div>
        }
      </CardContent>
    </Card>
  );
}

function AuditLogTab({ api }) {
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api('activity-logs');
      setLogs(r.activity_logs || []);
    } catch (e) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><ShieldCheck className="h-5 w-5 text-slate-700"/>Audit trail</CardTitle>
        <CardDescription>See recent portfolio activity and audit events for your properties.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex items-center justify-center py-8 text-slate-500"><Loader2 className="h-5 w-5 animate-spin mr-2"/>Loading activity...</div>
        ) : logs.length === 0 ? (
          <div className="text-center py-10 text-slate-500">No recent activity logged yet.</div>
        ) : (
          <div className="space-y-3">
            {logs.map((log) => (
              <div key={log.id} className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm dark:border-slate-800 dark:bg-slate-900">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-sm font-semibold text-slate-900 dark:text-slate-100">{log.action.replace(/_/g, ' ')}</div>
                    <div className="text-xs text-slate-500 dark:text-slate-400">{log.created_at ? new Date(log.created_at).toLocaleString() : 'No timestamp'}</div>
                  </div>
                  <Badge variant="outline" className="capitalize">{log.entity_type || 'activity'}</Badge>
                </div>
                <div className="mt-3 text-sm text-slate-600 dark:text-slate-300">
                  {log.property ? `${log.property.address_line1 || ''}${log.property.postcode ? ` · ${log.property.postcode}` : ''}` : `Property: ${log.property_id || 'N/A'}`}
                </div>
                <div className="mt-2 text-sm text-slate-600 dark:text-slate-300">User: {log.user?.name || log.user?.email || log.user_id || 'Unknown'}</div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function IssuesTab({ properties, profile }) {
  const [issues, setIssues] = useState([]);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ property_id: '', title: '', description: '' });
  const [saving, setSaving] = useState(false);
  const [files, setFiles] = useState([]);
  const [sendOpen, setSendOpen] = useState(null);
  const [sendTo, setSendTo] = useState('');

  const load = useCallback(async () => {
    try { const r = await api('issues'); setIssues(r.issues || []); } catch (e) { toast.error(e.message); }
    setLoading(false);
  }, []);
  useEffect(() => { load(); }, [load]);

  async function create() {
    if (!form.property_id || !form.title) { toast.error('Property and title required'); return; }
    setSaving(true);
    try {
      const urls = [];
      for (const f of files) urls.push((await uploadToBucket('issues', f)).path);
      await api('issues', { method: 'POST', body: JSON.stringify({ ...form, photo_urls: urls }) });
      toast.success('Issue reported. AI draft ready!');
      setOpen(false); setForm({ property_id: '', title: '', description: '' }); setFiles([]);
      load();
    } catch (e) { toast.error(e.message); } finally { setSaving(false); }
  }

  async function updateStatus(id, status) {
    try { await api(`issues/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }); load(); }
    catch (e) { toast.error(e.message); }
  }

  async function sendEmail(id) {
    try {
      await api(`issues/${id}/send`, { method: 'POST', body: JSON.stringify({ to: sendTo }) });
      toast.success(`Email sent to ${sendTo}`);
      setSendOpen(null); setSendTo('');
    } catch (e) { toast.error(e.message); }
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="flex items-center gap-2"><Wrench className="h-5 w-5 text-emerald-600"/>Repair & Issues</CardTitle>
          <CardDescription>Report issues. AI drafts professional repair emails automatically.</CardDescription>
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger asChild><Button className="bg-emerald-600 hover:bg-emerald-700"><Plus className="h-4 w-4 mr-2"/>Report issue</Button></DialogTrigger>
          <DialogContent>
            <DialogHeader><DialogTitle>Report an issue</DialogTitle></DialogHeader>
            <div className="space-y-3">
              <div>
                <Label>Property</Label>
                <Select value={form.property_id} onValueChange={(v)=>setForm({...form,property_id:v})}>
                  <SelectTrigger><SelectValue placeholder="Select property"/></SelectTrigger>
                  <SelectContent>{properties.map(p=><SelectItem key={p.id} value={p.id}>{p.address_line1}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div><Label>Title</Label><Input value={form.title} onChange={(e)=>setForm({...form,title:e.target.value})} placeholder="e.g. Leaking kitchen tap"/></div>
              <div><Label>Description</Label><Textarea rows={4} value={form.description} onChange={(e)=>setForm({...form,description:e.target.value})} placeholder="Describe the issue..."/></div>
              <div><Label>Photos (optional)</Label><Input type="file" multiple accept="image/*" onChange={(e)=>setFiles(Array.from(e.target.files||[]))}/></div>
            </div>
            <DialogFooter><Button onClick={create} disabled={saving} className="bg-emerald-600 hover:bg-emerald-700">{saving?<><Loader2 className="h-4 w-4 animate-spin mr-2"/>Drafting...</>:<><Sparkles className="h-4 w-4 mr-2"/>Submit & draft</>}</Button></DialogFooter>
          </DialogContent>
        </Dialog>
      </CardHeader>
      <CardContent>
        {loading ? <div className="flex items-center justify-center py-8 text-slate-500"><Loader2 className="h-5 w-5 animate-spin mr-2"/>Loading...</div>
          : issues.length === 0 ? <div className="text-center py-8 text-slate-500"><Wrench className="h-12 w-12 mx-auto mb-2 text-slate-300"/>No issues reported yet.</div>
          : <div className="space-y-3">{issues.map(i => {
              let draft = null;
              try { draft = i.ai_drafted_message ? JSON.parse(i.ai_drafted_message) : null; } catch {}
              const statusColor = i.status === 'open' ? 'bg-red-100 text-red-700' : i.status === 'in_progress' ? 'bg-yellow-100 text-yellow-700' : 'bg-green-100 text-green-700';
              return (
                <div key={i.id} className="border rounded-lg p-4">
                  <div className="flex items-start justify-between mb-2">
                    <div>
                      <h4 className="font-semibold text-slate-900">{i.title}</h4>
                      <p className="text-xs text-slate-500">{i.properties?.address_line1}</p>
                    </div>
                    <div className="flex gap-1">
                      {draft?.urgency && <Badge variant="outline" className="capitalize">{draft.urgency}</Badge>}
                      <Badge className={`capitalize ${statusColor}`}>{i.status}</Badge>
                    </div>
                  </div>
                  {i.description && <p className="text-sm text-slate-600 mb-2">{i.description}</p>}
                  {draft && (
                    <div className="mt-2 p-3 bg-emerald-50 border border-emerald-200 rounded">
                      <div className="text-xs font-semibold text-emerald-800 mb-1 flex items-center gap-1"><Sparkles className="h-3 w-3"/>AI-drafted email</div>
                      <div className="text-xs text-slate-700"><strong>Subject:</strong> {draft.subject}</div>
                      <pre className="text-xs text-slate-700 mt-1 whitespace-pre-wrap font-sans">{draft.body}</pre>
                    </div>
                  )}
                  <div className="flex gap-2 mt-3">
                    {i.status !== 'closed' && (
                      <Select value={i.status} onValueChange={(v)=>updateStatus(i.id, v)}>
                        <SelectTrigger className="w-36 h-8 text-xs"><SelectValue/></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="open">Open</SelectItem>
                          <SelectItem value="in_progress">In progress</SelectItem>
                          <SelectItem value="closed">Closed</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                    {draft && (
                      <Dialog open={sendOpen === i.id} onOpenChange={(o)=>setSendOpen(o?i.id:null)}>
                        <DialogTrigger asChild><Button size="sm" variant="outline"><Mail className="h-3 w-3 mr-1"/>Email this</Button></DialogTrigger>
                        <DialogContent>
                          <DialogHeader><DialogTitle>Send issue email</DialogTitle></DialogHeader>
                          <div className="space-y-3">
                            <div><Label>Recipient email</Label><Input type="email" value={sendTo} onChange={(e)=>setSendTo(e.target.value)} placeholder="landlord@example.com"/></div>
                            <p className="text-xs text-slate-500">The AI-drafted email below will be sent via Resend with reply-to set to your email.</p>
                          </div>
                          <DialogFooter><Button onClick={()=>sendEmail(i.id)} disabled={!sendTo} className="bg-emerald-600 hover:bg-emerald-700"><Send className="h-3 w-3 mr-1"/>Send</Button></DialogFooter>
                        </DialogContent>
                      </Dialog>
                    )}
                  </div>
                </div>
              );
            })}</div>
        }
      </CardContent>
    </Card>
  );
}

function LandlordOverview({ portfolio, properties, buildings, activity, notifications, conversations, onOpenTenancies, onOpenMessages, loc }) {
  const hierarchy = buildPropertyHierarchy(properties, buildings);
  const managedCount = portfolio.standaloneProperties + portfolio.buildings + portfolio.units;
  const currentActivity = activity.slice(0, 5);
  const unreadNotifications = notifications.filter((item) => !item.read_at);
  const unreadMessages = conversations.reduce((sum, item) => sum + Number(item.unread_count || 0), 0);
  const recentConversations = conversations.filter((item) => item.latest_message).slice(0, 4);
  const propertyLabelById = new Map(properties.map((property) => [property.id, property.name || property.unit_name || property.address_line1]));

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatCard icon={Home} label="Standalone properties" value={portfolio.standaloneProperties} color="bg-blue-100 text-brand-600"/>
        <StatCard icon={Building2} label="Buildings / units" value={`${portfolio.buildings} / ${portfolio.units}`} color="bg-indigo-100 text-indigo-600"/>
        <StatCard icon={FileText} label="Active tenancies / occupants" value={`${portfolio.activeTenancies} / ${portfolio.activeOccupants}`} color="bg-emerald-100 text-emerald-600"/>
        <StatCard icon={TrendingUp} label="Estimated monthly rent" value={portfolio.monthlyRentCount ? formatCurrency(portfolio.monthlyRent, loc?.currency || 'GBP', loc?.locale) : '—'} color="bg-cyan-100 text-cyan-600"/>
      </div>
      <p className="text-xs text-slate-500">
        Portfolio: {managedCount} standalone properties, buildings and building units. Monthly rent is estimated from {portfolio.monthlyRentCount} active tenancy term(s) with a recognized frequency. Outstanding rent is not shown because a complete, reliable due schedule is not available.
      </p>

      <Card>
        <CardHeader><CardTitle>Portfolio structure</CardTitle><CardDescription>Building units are grouped under their building and are not counted as standalone properties.</CardDescription></CardHeader>
        <CardContent className="space-y-3">
          {hierarchy.standaloneProperties.map((property) => (
            <div key={property.id} className="rounded-lg border p-3 text-sm">
              <strong>{property.name || property.address_line1}</strong>
              <span className="ml-2 text-slate-500">{[property.address_line1, property.city, property.postcode].filter(Boolean).join(', ')}</span>
            </div>
          ))}
          {hierarchy.buildings.map((building) => (
            <div key={building.id} className="rounded-lg border p-3">
              <div className="font-semibold">{building.name || building.address_line1}</div>
              <div className="mt-1 text-xs text-slate-500">{[building.address_line1, building.city, building.postcode].filter(Boolean).join(', ') || 'Address not provided'} · {building.units.length} unit(s)</div>
              {building.units.length ? (
                <ul className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
                  {building.units.map((unit) => <li key={unit.id}>{unit.unit_name || unit.name || unit.address_line1 || 'Unit'}</li>)}
                </ul>
              ) : <p className="mt-2 text-xs text-slate-500">No units recorded.</p>}
            </div>
          ))}
          {hierarchy.orphanedUnits.map((unit) => (
            <div key={unit.id} className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
              {unit.unit_name || unit.name || unit.address_line1 || 'Unit'} · Parent building unavailable
            </div>
          ))}
          {managedCount === 0 && <p className="py-5 text-center text-sm text-slate-500">No properties or buildings yet. Add your first property from the Properties section.</p>}
        </CardContent>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Needs attention</CardTitle></CardHeader>
          <CardContent className="space-y-3 text-sm">
            <div className="flex items-center justify-between"><span>Draft tenancies awaiting activation</span><Badge variant="outline">{portfolio.draftTenancies.length}</Badge></div>
            {portfolio.draftTenancies.slice(0, 4).map((tenancy) => (
              <div key={tenancy.id} className="rounded border p-2">
                <div className="font-medium">{tenancy.property_label || tenancy.building_label || 'Tenancy draft'}</div>
                <div className="text-xs text-slate-500">{(tenancy.draft_occupants || []).map((occupant) => occupant.name || occupant.email).filter(Boolean).join(', ') || 'Prospective tenants not entered'}</div>
              </div>
            ))}
            <div className="flex items-center justify-between"><span>Open maintenance requests</span><Badge variant="outline">{portfolio.openMaintenance.length}</Badge></div>
            {portfolio.openMaintenance.slice(0, 4).map((request) => (
              <div key={request.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-2 text-xs">
                <span>{request.title || 'Maintenance request'} · {propertyLabelById.get(request.property_id) || 'Property'}</span>
                <Badge variant="outline">{request.status || 'open'}</Badge>
              </div>
            ))}
            <div className="flex items-center justify-between"><span>Upcoming inspections</span><Badge variant="outline">{portfolio.upcomingInspections.length}</Badge></div>
            <div className="flex items-center justify-between"><span>Compliance alerts (due within 60 days or expired)</span><Badge variant="outline">{portfolio.complianceAlerts.length}</Badge></div>
            <Button size="sm" variant="outline" onClick={onOpenTenancies}>Manage tenancies</Button>
            <div className="border-t pt-3">
              <div className="flex items-center justify-between"><span>Unread messages</span><Badge variant="outline">{unreadMessages}</Badge></div>
              {recentConversations.map((conversation) => <div key={conversation.conversation_key} className="mt-2 rounded border p-2 text-xs">
                <div className="font-medium">{conversation.counterpart.name} · {conversation.property_label}</div>
                <div className="truncate text-slate-500">{conversation.latest_message.content}</div>
              </div>)}
              {!recentConversations.length && <p className="mt-2 text-xs text-slate-500">No recent messages.</p>}
              <Button size="sm" variant="outline" className="mt-2" onClick={onOpenMessages}>Open messages</Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Recent activity and notifications</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {currentActivity.map((item) => (
              <div key={item.id} className="rounded border p-2">
                <div>{item.details || item.action || 'Portfolio activity'}</div>
                <div className="text-xs text-slate-500">{item.created_at ? new Date(item.created_at).toLocaleString() : ''}{item.property?.address_line1 ? ` · ${item.property.address_line1}` : ''}</div>
              </div>
            ))}
            {unreadNotifications.slice(0, 4).map((item) => <div key={item.id} className="rounded border border-brand-200 bg-brand-50 p-2">{item.message}</div>)}
            {!currentActivity.length && !unreadNotifications.length && <p className="py-4 text-slate-500">No recent activity or unread notifications.</p>}
          </CardContent>
        </Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader><CardTitle>Upcoming inspections</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {portfolio.upcomingInspections.slice(0, 5).map((inspection) => <div key={inspection.id} className="rounded border p-2">{inspection.title || 'Property inspection'} · {new Date(inspection.scheduled_at).toLocaleString()} · {inspection.status}</div>)}
            {!portfolio.upcomingInspections.length && <p className="text-slate-500">No upcoming inspections.</p>}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Compliance alerts</CardTitle></CardHeader>
          <CardContent className="space-y-2 text-sm">
            {portfolio.complianceAlerts.slice(0, 5).map((item) => <div key={item.id} className="rounded border p-2">{item.type || 'Compliance item'} · expires {item.expiry_date}</div>)}
            {!portfolio.complianceAlerts.length && <p className="text-slate-500">No compliance items are due within 60 days.</p>}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}

function TenantPersonalDashboard({ api, tenancy, messageConversations, onNavigate }) {
  const [summary, setSummary] = useState(null);
  const [sharedInventoryCount, setSharedInventoryCount] = useState(0);
  const [latestPayment, setLatestPayment] = useState(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    if (!tenancy?.id) {
      setSummary(null);
      setLoading(false);
      return () => { active = false; };
    }
    (async () => {
      setLoading(true);
      try {
        const [result, inventoryResult, rentResult] = await Promise.all([
          api(`tenant/dashboard?tenancy_id=${encodeURIComponent(tenancy.id)}`),
          api(`tenant/inventories?tenancy_id=${encodeURIComponent(tenancy.id)}`),
          tenancy.status === 'active'
            ? api(`rent/ledger?tenancy_id=${encodeURIComponent(tenancy.id)}`)
            : Promise.resolve({ ledger: [] }),
        ]);
        if (active) {
          setSummary(result);
          setSharedInventoryCount((inventoryResult.inventories || []).length);
          setLatestPayment(rentResult.ledger?.[0]?.payment_history?.[0] || null);
        }
      }
      catch (error) { toast.error(error.message); }
      finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [api, tenancy?.id]);
  if (loading) return <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin"/></div>;
  if (!tenancy || !summary?.tenancy) return <Card><CardContent className="py-12 text-center text-slate-500">No tenancy is linked to this account.</CardContent></Card>;
  const tenancyConversations = (messageConversations || []).filter((item) => item.tenancy_id === tenancy.id);
  const latestConversation = tenancyConversations.find((item) => item.latest_message);
  const unreadMessages = tenancyConversations.reduce((sum, item) => sum + Number(item.unread_count || 0), 0);
  return <div className="grid gap-4 md:grid-cols-2">
    <Card><CardHeader><CardTitle>{tenancy.property?.name || tenancy.property?.unit_name || tenancy.building?.name || 'My tenancy'}</CardTitle><CardDescription>Overview for the selected tenancy</CardDescription></CardHeader><CardContent className="space-y-2 text-sm">
      {tenancy.property?.photo_urls?.[0] && <img src={tenancy.property.photo_urls[0]} alt="Selected property" className="mb-3 h-44 w-full rounded-lg object-cover"/>}
      <div><strong>Address:</strong> {[tenancy.property?.address_line1 || tenancy.building?.address_line1, tenancy.property?.city || tenancy.building?.city, tenancy.property?.postcode || tenancy.building?.postcode].filter(Boolean).join(', ') || 'Not provided'}</div>
      {tenancy.property?.unit_name && <div><strong>Flat/unit:</strong> {tenancy.property.unit_name}</div>}
      {summary.building && <div><strong>Building:</strong> {summary.building.name}</div>}
      {summary.room && <div><strong>Assigned room:</strong> {summary.room.name}</div>}
      <div><strong>Landlord:</strong> {summary.landlord?.name || 'Not provided'}</div>
      {summary.landlord?.phone && <div><strong>Landlord contact:</strong> {summary.landlord.phone}</div>}
      <div><strong>Tenancy status:</strong> {tenancy.status}</div>
      <div><strong>Dates:</strong> {tenancy.start_date || 'Not set'} – {tenancy.end_date || 'Open'}</div>
      {tenancy.rent_amount != null && <div><strong>Rent:</strong> £{tenancy.rent_amount} / {tenancy.rent_frequency || 'monthly'}</div>}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>My activity</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
      <div>Unread messages: {unreadMessages}</div>
      <div>Unread notifications: {summary.unread_notifications || 0}</div>
      <div className="rounded border p-2">
        <div className="font-medium">Recent communication</div>
        {latestConversation
          ? <div className="mt-1 text-xs text-slate-500">{latestConversation.counterpart.name} · {latestConversation.latest_message.content} · {new Date(latestConversation.latest_message.created_at).toLocaleString()}</div>
          : <div className="mt-1 text-xs text-slate-500">No messages in this tenancy yet.</div>}
      </div>
      <div>Open maintenance requests: {summary.maintenance?.length || 0}</div>
      <div>Upcoming inspections: {summary.inspections?.length || 0}</div>
      <div>Shared inventories: {sharedInventoryCount}</div>
      <div>
        Latest recorded payment: {latestPayment
          ? `£${latestPayment.amount} · ${latestPayment.confirmed ? 'landlord confirmed' : latestPayment.status}`
          : 'No payment record available'}
      </div>
      {summary.inspections?.slice(0, 3).map((inspection) => (
        <div key={inspection.id} className="rounded border p-2 text-xs">
          {inspection.title || 'Property inspection'} · {new Date(inspection.scheduled_at).toLocaleString()}
        </div>
      ))}
      {tenancy.rent_amount != null && <p className="text-xs text-slate-500">Rent payment status is available in My Rent. No due figure is shown here unless it can be calculated from verified records.</p>}
      <div className="flex flex-wrap gap-2 pt-2">
        <Button size="sm" variant="outline" onClick={() => onNavigate('rent-ledger')}>My Rent</Button>
        <Button size="sm" variant="outline" onClick={() => onNavigate('maintenance')}>My Maintenance</Button>
        <Button size="sm" variant="outline" onClick={() => onNavigate('chat', latestConversation)}>Messages</Button>
        <Button size="sm" variant="outline" onClick={() => onNavigate('notifications')}>Notifications</Button>
      </div>
    </CardContent></Card>
  </div>;
}

function TenantPropertyPanel({ api, tenancy }) {
  const [communalAreas, setCommunalAreas] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true);
    if (!tenancy) {
      setCommunalAreas([]);
      setLoading(false);
      return () => { active = false; };
    }
    const query = tenancy.scope === 'building' && tenancy.building_id
      ? `communal-areas?building_id=${encodeURIComponent(tenancy.building_id)}`
      : tenancy.property_id
        ? `communal-areas?property_id=${encodeURIComponent(tenancy.property_id)}`
        : null;
    if (!query) {
      setCommunalAreas([]);
      setLoading(false);
      return () => { active = false; };
    }
    api(query)
      .then((result) => { if (active) setCommunalAreas(result.communal_areas || []); })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load shared property information'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, tenancy?.id, tenancy?.scope, tenancy?.building_id, tenancy?.property_id]);

  if (!tenancy) return <Card><CardContent className="py-12 text-center text-slate-500">No tenancy is linked to this account.</CardContent></Card>;
  const property = tenancy.property;
  const building = tenancy.building;
  const photos = property?.photo_urls?.length ? property.photo_urls : building?.photo_urls || [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{property?.name || property?.unit_name || building?.name || 'My Property'}</CardTitle>
        <CardDescription>{[property?.address_line1 || building?.address_line1, property?.address_line2 || building?.address_line2, property?.city || building?.city, property?.postcode || building?.postcode].filter(Boolean).join(', ') || 'Address not provided'}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {photos.length > 0 ? <img src={photos[0]} alt="Property" className="h-56 w-full rounded-xl object-cover"/> : <div className="flex h-40 items-center justify-center rounded-xl bg-slate-100 text-sm text-slate-500">No property photograph is available.</div>}
        {property?.unit_name && <div className="text-sm"><strong>Flat/unit:</strong> {property.unit_name}</div>}
        {tenancy.rooms?.length > 0 && <div className="text-sm"><strong>Assigned room:</strong> {tenancy.rooms.filter((room) => !room.ended_at).map((room) => room.name).join(', ') || tenancy.rooms.map((room) => room.name).join(', ')}</div>}
        <div>
          <h3 className="font-semibold">Relevant communal areas</h3>
          {loading ? <Loader2 className="mt-2 h-4 w-4 animate-spin"/> : communalAreas.length
            ? <ul className="mt-2 list-inside list-disc text-sm">{communalAreas.map((area) => <li key={area.id}>{area.name}{area.area_type ? ` · ${area.area_type}` : ''}</li>)}</ul>
            : <p className="mt-1 text-sm text-slate-500">No communal areas are recorded for this tenancy.</p>}
        </div>
      </CardContent>
    </Card>
  );
}

function TenantTenanciesPanel({ tenancy, onNavigate }) {
  if (!tenancy) return <Card><CardContent className="py-12 text-center text-slate-500">No tenancy history is linked to this account.</CardContent></Card>;
  const address = [tenancy.property?.address_line1 || tenancy.building?.address_line1, tenancy.property?.city || tenancy.building?.city, tenancy.property?.postcode || tenancy.building?.postcode].filter(Boolean).join(', ');
  const agreement = tenancy.agreements?.[0];
  return (
    <Card>
      <CardHeader>
        <CardTitle>{tenancy.property?.name || tenancy.property?.unit_name || tenancy.building?.name || 'My tenancy'}</CardTitle>
        <CardDescription>{tenancy.scope?.replaceAll('_', ' ') || 'property'} · {tenancy.status}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <div><strong>Landlord:</strong> {tenancy.landlord?.name || 'Not provided'}{tenancy.landlord?.phone ? ` · ${tenancy.landlord.phone}` : ''}{tenancy.landlord?.email ? ` · ${tenancy.landlord.email}` : ''}</div>
          <div><strong>Address:</strong> {address || 'Not provided'}</div>
          {tenancy.property?.unit_name && <div><strong>Flat/unit:</strong> {tenancy.property.unit_name}</div>}
          {tenancy.rooms?.length > 0 && <div><strong>Assigned room:</strong> {tenancy.rooms.filter((room) => !room.ended_at).map((room) => room.name).join(', ') || tenancy.rooms.map((room) => room.name).join(', ')}</div>}
          <div><strong>Tenancy type:</strong> {tenancy.tenancy_type || 'Not provided'}</div>
          <div><strong>Dates:</strong> {tenancy.start_date || 'Not set'} – {tenancy.end_date || 'Open'}</div>
          <div><strong>Rent:</strong> {tenancy.rent_amount == null ? 'Not set' : `£${tenancy.rent_amount} / ${tenancy.rent_frequency || 'monthly'}`}</div>
          <div><strong>Deposit:</strong> {tenancy.deposit_amount == null ? 'Not set' : `£${tenancy.deposit_amount}`}{tenancy.deposit_status ? ` · ${tenancy.deposit_status}` : ''}</div>
          <div><strong>Agreement:</strong> {agreement?.status || 'Not recorded'}</div>
        </div>
        {tenancy.occupants?.length > 0 && (
          <div>
            <h3 className="font-semibold">Joint occupants</h3>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              {tenancy.occupants.map((occupant) => (
                <div key={occupant.id} className="rounded border p-3 text-sm">
                  <div className="font-medium">{occupant.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' ') || 'Tenant'} {occupant.is_lead && <Badge className="ml-1">Lead tenant</Badge>}</div>
                  <div className="text-slate-500">{occupant.email}</div>
                  {occupant.phone && <div className="text-slate-500">{occupant.phone}</div>}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => onNavigate('rent-ledger')}>My Rent</Button>
          {agreement && <Button size="sm" variant="outline" onClick={() => onNavigate('tenant-agreements')}>My Agreement</Button>}
          <Button size="sm" variant="outline" onClick={() => onNavigate('documents')}>My Documents</Button>
        </div>
      </CardContent>
    </Card>
  );
}

function InspectionsTab({ api }) {
  const [inspections, setInspections] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try { const result = await api('inspections'); setInspections(result.inspections || []); }
      catch (error) { toast.error(error.message); }
      finally { setLoading(false); }
    })();
  }, [api]);
  return <Card><CardHeader><CardTitle>Inspections</CardTitle></CardHeader><CardContent>
    {loading ? <Loader2 className="h-5 w-5 animate-spin"/> : inspections.length === 0 ? <p className="text-sm text-slate-500">No inspections.</p> : <div className="space-y-2">{inspections.map((inspection) => <div key={inspection.id} className="rounded-lg border p-3 text-sm"><div className="font-medium">{inspection.title || 'Property inspection'}</div><div className="text-xs text-slate-500">{inspection.scheduled_at ? new Date(inspection.scheduled_at).toLocaleString() : 'No schedule'} · {inspection.status}</div></div>)}</div>}
  </CardContent></Card>;
}

function RentLedgerTab({ api, role, tenancyId }) {
  const [ledger, setLedger] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true);
    (async () => {
      if (role === 'tenant' && !tenancyId) {
        if (active) {
          setLedger([]);
          setLoading(false);
        }
        return;
      }
      try {
        const path = role === 'tenant' ? `rent/ledger?tenancy_id=${encodeURIComponent(tenancyId)}` : 'rent/ledger';
        const result = await api(path);
        if (active) setLedger(result.ledger || []);
      }
      catch (error) { toast.error(error.message); }
      finally { if (active) setLoading(false); }
    })();
    return () => { active = false; };
  }, [api, role, tenancyId]);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Rent ledger</CardTitle>
        <CardDescription>Payment records are tenancy-specific. Approval records landlord confirmation, not bank verification.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {loading ? <Loader2 className="h-5 w-5 animate-spin"/> : ledger.length === 0 ? <p className="text-sm text-slate-500">No rent records are available for this tenancy.</p> : ledger.map((row) => (
          <div key={row.tenancy_id} className="space-y-2 rounded-lg border p-4">
            <div className="font-semibold">£{row.rent_amount || 0} / {row.rent_frequency}</div>
            <div className="grid gap-2 text-sm sm:grid-cols-3">
              <div><span className="text-slate-500">Outstanding:</span> £{Number(row.outstanding_balance || 0).toFixed(2)}</div>
              <div><span className="text-slate-500">Overdue:</span> £{Number(row.overdue_balance || 0).toFixed(2)}</div>
              <div><span className="text-slate-500">Next due:</span> {row.next_payment_due || 'No upcoming payment'}</div>
            </div>
            {row.period_rows?.length > 0 && (
              <div className="space-y-1">
                <div className="text-xs font-semibold uppercase tracking-wide text-slate-500">Rent periods</div>
                {row.period_rows.filter((period) => period.due_date <= new Date().toISOString().slice(0, 10)
                  || period.due_date === row.next_payment_due).slice(-12).map((period) => (
                  <div key={period.period} className="grid grid-cols-2 gap-2 rounded border px-3 py-2 text-xs sm:grid-cols-6">
                    <span>Period {period.period} · {period.rent_frequency}</span>
                    <span>Due {period.due_date}</span>
                    <span>Paid £{Number(period.paid).toFixed(2)}</span>
                    <span>Pending £{Number(period.pending).toFixed(2)}</span>
                    <span className={period.overdue ? 'text-red-700' : period.status === 'paid' ? 'text-emerald-700' : 'text-amber-700'}>
                      {period.status}{period.overdue && period.status !== 'overdue' ? ' · overdue' : ''} · £{Number(period.balance).toFixed(2)} outstanding
                    </span>
                  </div>
                ))}
              </div>
            )}
            {row.payment_history.length === 0 ? <p className="text-xs text-slate-500">No recorded payments.</p> : (
              <div className="space-y-1">
                {row.payment_history.map((payment) => (
                  <div key={payment.id} className="grid grid-cols-2 gap-2 rounded border px-3 py-2 text-xs sm:grid-cols-4">
                    <span>£{payment.amount}</span>
                    <span>{payment.payment_date || 'No date'}</span>
                    <span>{payment.reference || 'No reference'}</span>
                    <span className={payment.confirmed ? 'text-emerald-700' : 'text-amber-700'}>{payment.confirmed ? 'Landlord confirmed' : payment.status}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function LandlordTenanciesTab({ api, properties, onChanged }) {
  const [tenancies, setTenancies] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api('tenancies');
      setTenancies(result.tenancies || []);
    } catch (error) {
      toast.error(error.message || 'Unable to load tenancies');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  async function endTenancy(tenancy) {
    if (!window.confirm('End this tenancy today? This will close its active room assignments.')) return;
    try {
      const today = new Date().toISOString().slice(0, 10);
      await api(`tenancies/${tenancy.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'ended', end_date: today }),
      });
      toast.success('Tenancy ended');
      await load();
      onChanged();
    } catch (error) {
      toast.error(error.message || 'Unable to end tenancy');
    }
  }

  async function activateTenancy(tenancy) {
    if (!window.confirm('Activate this tenancy and create tenant invitations now?')) return;
    try {
      const result = await api(`tenancies/${tenancy.id}/activate`, { method: 'POST' });
      toast.success('Tenancy activated and invitations created');
      if (result.warning) toast.error(result.warning);
      await load();
      onChanged();
    } catch (error) {
      toast.error(error.message || 'Unable to activate tenancy');
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tenancies</CardTitle>
        <CardDescription>Manage drafts, active tenancies, and tenancy history for your properties.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {properties.map((property) => (
          <div key={property.id} className="flex items-center justify-between gap-3 rounded-lg border p-3">
            <div className="text-sm font-medium">{property.name || property.address_line1}</div>
            <TenancyDialog propertyId={property.id} buildingId={property.building_id} onCreated={() => { load(); onChanged(); }} />
          </div>
        ))}
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin"/></div>
        ) : tenancies.length === 0 ? (
          <p className="py-6 text-center text-sm text-slate-500">No tenancies recorded yet.</p>
        ) : (
          <div className="space-y-3">
            {tenancies.map((tenancy) => (
              <div key={tenancy.id} className="rounded-lg border p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <div className="font-semibold">{tenancy.property_label || tenancy.building_label || 'Building tenancy'}</div>
                    <div className="text-sm text-slate-600">{[
                      tenancy.property?.address_line1 || tenancy.building?.address_line1,
                      tenancy.property?.city || tenancy.building?.city,
                      tenancy.property?.postcode || tenancy.building?.postcode,
                    ].filter(Boolean).join(', ') || 'Address not provided'}</div>
                    <div className="mt-1 text-xs capitalize text-slate-500">{tenancy.scope?.replaceAll('_', ' ') || 'property'} · {tenancy.tenancy_type || 'type not set'} · {tenancy.start_date || 'Start date not set'} – {tenancy.end_date || 'Open'}</div>
                    {tenancy.status === 'draft' ? (
                      <div className="mt-2 text-sm text-slate-600">
                        Prospective occupants: {(tenancy.draft_occupants || []).map((occupant) => occupant.email || [occupant.first_name, occupant.last_name].filter(Boolean).join(' ')).filter(Boolean).join(', ') || 'Not entered'}
                      </div>
                    ) : (
                      <div className="mt-3 grid gap-2 sm:grid-cols-2">
                        {(tenancy.occupants || []).map((occupant) => (
                          <div key={occupant.id} className="rounded border p-2 text-xs">
                            <div className="font-medium">{occupant.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' ') || 'Tenant'} {occupant.is_lead && <Badge className="ml-1">Lead tenant</Badge>}</div>
                            <div>{occupant.email || 'Email not provided'}</div>
                            {occupant.phone && <div>{occupant.phone}</div>}
                          </div>
                        ))}
                        {!tenancy.occupants?.length && <div className="text-xs text-slate-500">Tenant not linked.</div>}
                      </div>
                    )}
                    {tenancy.rooms?.length > 0 && <div className="mt-2 text-xs text-slate-600">Room(s): {tenancy.rooms.filter((room) => !room.ended_at).map((room) => room.name).join(', ') || tenancy.rooms.map((room) => room.name).join(', ')}</div>}
                    <div className="mt-2 flex flex-wrap gap-3 text-xs text-slate-600">
                      {tenancy.rent_amount != null && <span>Rent: £{tenancy.rent_amount} / {tenancy.rent_frequency || 'monthly'}</span>}
                      {tenancy.deposit_amount != null && <span>Deposit: £{tenancy.deposit_amount}{tenancy.deposit_status ? ` · ${tenancy.deposit_status}` : ''}</span>}
                      <span>Agreement: {tenancy.agreements?.[0]?.status || 'Not recorded'}</span>
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={tenancy.status === 'active' ? 'default' : 'outline'}>{tenancy.status || 'active'}</Badge>
                    {tenancy.status === 'draft' && (
                      <>
                        <TenancyDialog
                          key={tenancy.id}
                          tenancy={tenancy}
                          propertyId={tenancy.property_id}
                          buildingId={tenancy.building_id}
                          onCreated={() => { load(); onChanged(); }}
                        />
                        <Button type="button" size="sm" onClick={() => activateTenancy(tenancy)}>Activate & invite</Button>
                      </>
                    )}
                    {tenancy.status === 'active' && (
                      <Button type="button" size="sm" variant="outline" onClick={() => endTenancy(tenancy)}>End tenancy</Button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function LandlordTenantsTab({ api }) {
  const [invitations, setInvitations] = useState([]);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api('invitations');
      setInvitations(result.invitations || []);
    } catch (error) {
      toast.error(error.message || 'Unable to load tenants');
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tenants and invitations</CardTitle>
        <CardDescription>Tenant access is created from a tenancy invitation.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin"/></div>
        ) : invitations.length === 0 ? (
          <p className="py-6 text-center text-sm text-slate-500">No tenant invitations yet. Create a tenancy to invite a tenant.</p>
        ) : (
          <div className="space-y-3">
            {invitations.map((invitation) => (
              <div key={invitation.id} className="flex flex-wrap items-start justify-between gap-3 rounded-lg border p-4">
                <div>
                  <div className="font-semibold">{invitation.tenant_name}</div>
                  <div className="text-sm text-slate-600">{invitation.email}</div>
                  <div className="mt-1 text-xs text-slate-500">
                    {invitation.property?.name || 'Building tenancy'} · email {invitation.email_status}
                  </div>
                  {invitation.rooms?.length > 0 && (
                    <div className="mt-1 text-xs text-slate-500">
                      Rooms: {invitation.rooms.map((room) => room.name).join(', ')}
                    </div>
                  )}
                  {invitation.expires_at && invitation.status === 'pending' && (
                    <div className="mt-1 text-xs text-slate-500">Expires {new Date(invitation.expires_at).toLocaleDateString()}</div>
                  )}
                </div>
                <Badge variant={invitation.status === 'accepted' ? 'default' : 'outline'}>{invitation.status}</Badge>
              </div>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function StatCard({ icon: Icon, label, value, color }) {
  return (
    <Card className="border-slate-200">
      <CardContent className="pt-6">
        <div className="flex items-center gap-3">
          <div className={`h-10 w-10 rounded-lg flex items-center justify-center ${color}`}><Icon className="h-5 w-5"/></div>
          <div>
            <div className="text-2xl font-bold text-slate-900">{value}</div>
            <div className="text-xs text-slate-500">{label}</div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

function NoticesTab({ api, profile, tenancies }) {
  const [notices, setNotices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState('');
  const [form, setForm] = useState({
    tenancy_id: '',
    category: 'General tenancy communication',
    title: '',
    message: '',
  });
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await api('notices');
      setNotices(result.notices || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  const selected = notices.find((notice) => notice.id === selectedId) || notices[0] || null;

  async function save(issue = false) {
    if (!form.tenancy_id || !form.title.trim() || !form.message.trim()) {
      toast.error('Select a tenancy and enter a title and message');
      return;
    }
    setSaving(true);
    try {
      const result = await api('notices', {
        method: 'POST',
        body: JSON.stringify({ ...form, issue }),
      });
      setSelectedId(result.notice?.id || '');
      setForm({ tenancy_id: '', category: 'General tenancy communication', title: '', message: '' });
      await load();
      toast.success(issue ? 'Notice issued' : 'Notice draft saved');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function acknowledge(noticeId) {
    try {
      await api('notices/acknowledge', {
        method: 'POST',
        body: JSON.stringify({ notice_id: noticeId }),
      });
      await load();
      toast.success('Receipt acknowledged');
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function withdraw(notice) {
    const reason = window.prompt('Optional reason for withdrawing this notice');
    if (reason === null) return;
    try {
      await api(`notices/${notice.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ action: 'withdraw', reason }),
      });
      await load();
      toast.success('Notice withdrawn');
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[320px_minmax(0,1fr)]">
      <Card>
        <CardHeader>
          <CardTitle>{profile?.role === 'landlord' ? 'Tenancy Notices' : 'My Notices'}</CardTitle>
          <CardDescription>
            Platform communication is separate from formal legal notices and does not guarantee legal validity or service.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {profile?.role === 'landlord' && (
            <div className="space-y-3 rounded-lg border p-3">
              <div>
                <Label>Tenancy</Label>
                <Select value={form.tenancy_id} onValueChange={(value) => setForm({ ...form, tenancy_id: value })}>
                  <SelectTrigger><SelectValue placeholder="Select tenancy"/></SelectTrigger>
                  <SelectContent>
                    {(tenancies || []).filter((tenancy) => tenancy.status !== 'draft').map((tenancy) => (
                      <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property?.address_line1 || tenancy.property?.name || tenancy.id}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label>Category</Label>
                <Select value={form.category} onValueChange={(value) => setForm({ ...form, category: value })}>
                  <SelectTrigger><SelectValue/></SelectTrigger>
                  <SelectContent>
                    {[
                      'General tenancy communication',
                      'Property access arrangements',
                      'Inspection notifications',
                      'Maintenance-related notices',
                      'Rent-related notices',
                      'Tenancy correspondence',
                      'Other landlord-defined notice',
                    ].map((category) => <SelectItem key={category} value={category}>{category}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              <div><Label>Title</Label><Input value={form.title} onChange={(event) => setForm({ ...form, title: event.target.value })}/></div>
              <div><Label>Message</Label><Textarea rows={5} value={form.message} onChange={(event) => setForm({ ...form, message: event.target.value })}/></div>
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => save(false)} disabled={saving}>Save draft</Button>
                <Button onClick={() => save(true)} disabled={saving}>Preview and issue</Button>
              </div>
            </div>
          )}
          {loading ? (
            <div className="py-6 text-center text-slate-500"><Loader2 className="mr-2 inline h-4 w-4 animate-spin"/>Loading notices...</div>
          ) : notices.length === 0 ? (
            <div className="py-6 text-center text-sm text-slate-500">No notices yet.</div>
          ) : (
            notices.map((notice) => (
              <button
                type="button"
                key={notice.id}
                onClick={() => setSelectedId(notice.id)}
                className={`w-full rounded-lg border p-3 text-left ${selected?.id === notice.id ? 'border-brand-500 bg-brand-50' : 'border-slate-200'}`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="font-semibold text-sm">{notice.title}</div>
                  <Badge variant="outline" className="capitalize">{notice.status}</Badge>
                </div>
                <div className="mt-1 text-xs text-slate-500">{notice.category}</div>
              </button>
            ))
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>{selected?.title || 'Select a notice'}</CardTitle>
          {selected && <CardDescription>{selected.category} · {selected.issued_at ? new Date(selected.issued_at).toLocaleString() : 'Draft'}</CardDescription>}
        </CardHeader>
        <CardContent>
          {selected ? (
            <div className="space-y-4">
              <div className="whitespace-pre-wrap text-sm text-slate-700">{selected.message}</div>
              {Array.isArray(selected.attachments) && selected.attachments.length > 0 && (
                <div className="text-sm">
                  <div className="font-semibold">Attachments</div>
                  {selected.attachments.map((attachment, index) => (
                    <div key={index} className="text-slate-600">{attachment.name || attachment.file_path || 'Attachment'}</div>
                  ))}
                </div>
              )}
              {profile?.role === 'tenant' && selected.status === 'issued' && (
                selected.acknowledgements?.some((ack) => ack.recipient_id === profile.id)
                  ? <Badge variant="secondary">Receipt acknowledged</Badge>
                  : <Button onClick={() => acknowledge(selected.id)}>Acknowledge receipt</Button>
              )}
              {profile?.role === 'landlord' && selected.status === 'issued' && (
                <div className="flex items-center justify-between gap-3">
                  <div className="text-xs text-slate-500">
                    {(selected.tenancy_notice_recipients || []).length} recipient(s)
                    {' · '}
                    {(selected.acknowledgements || []).length} acknowledged
                  </div>
                  <Button variant="outline" size="sm" onClick={() => withdraw(selected)}>Withdraw</Button>
                </div>
              )}
              {selected.withdrawal_reason && (
                <p className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
                  Withdrawal reason: {selected.withdrawal_reason}
                </p>
              )}
            </div>
          ) : <p className="py-12 text-center text-sm text-slate-500">Select a notice to read it.</p>}
        </CardContent>
      </Card>
    </div>
  );
}

function ApplicationsTab({ api, profile, properties }) {
  const [applications, setApplications] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({ property_id: '', rent_offer: '', move_in_date: '', message: '' });
  const [saving, setSaving] = useState(false);
  const [requirements, setRequirements] = useState([]);
  const [requirementForm, setRequirementForm] = useState({ tenancy_id: '', document_type: '', instructions: '' });
  const [submittedDocumentTypes, setSubmittedDocumentTypes] = useState('');

  const load = useCallback(async () => {
    try {
      const requirementsUrl = profile?.role === 'tenant' && properties?.[0]?.id
        ? `application-requirements?property_id=${encodeURIComponent(properties[0].id)}`
        : 'application-requirements';
      const [applicationResult, requirementResult] = await Promise.all([
        api('applications'),
        api(requirementsUrl),
      ]);
      setApplications(applicationResult.applications || []);
      setRequirements(requirementResult.requirements || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role, properties]);

  useEffect(() => { load(); }, [load]);

  async function apply() {
    if (!form.property_id) { toast.error('Select a property'); return; }
    if (!form.rent_offer) { toast.error('Rent offer required'); return; }
    setSaving(true);
    try {
      await api('applications', { method: 'POST', body: JSON.stringify({
        property_id: form.property_id,
        applicant_email: profile?.email,
        applicant_name: profile?.name || '',
        rent_offer: Number(form.rent_offer),
        move_in_date: form.move_in_date || null,
        message: form.message || null,
        submitted_documents: submittedDocumentTypes
          .split(',')
          .map((documentType) => documentType.trim())
          .filter(Boolean)
          .map((documentType) => ({ document_type: documentType })),
      })});
      toast.success('Application submitted');
      setForm({ property_id: '', rent_offer: '', move_in_date: '', message: '' });
      setSubmittedDocumentTypes('');
      load();
    } catch (err) {
      toast.error(err.message);
    } finally { setSaving(false); }
  }

  async function updateStatus(applicationId, status) {
    try {
      const body = { status };
      if (status === 'rejected') {
        const reason = window.prompt('Enter a reason for rejection');
        if (!reason?.trim()) { toast.error('A rejection reason is required'); return; }
        body.rejection_reason = reason.trim();
      }
      if (status === 'additional_info_requested') {
        const request = window.prompt('What additional information or replacement document is required?');
        if (!request?.trim()) { toast.error('A request is required'); return; }
        body.additional_information_requested = request.trim();
      }
      await api(`applications/${applicationId}`, { method: 'PATCH', body: JSON.stringify(body) });
      load();
      toast.success('Application updated');
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function addRequirement() {
    if (!requirementForm.document_type.trim()) {
      toast.error('Document type is required');
      return;
    }
    try {
      await api('application-requirements', {
        method: 'POST',
        body: JSON.stringify({
          tenancy_id: requirementForm.tenancy_id || null,
          document_type: requirementForm.document_type,
          instructions: requirementForm.instructions,
          required: true,
        }),
      });
      toast.success('Application requirement configured');
      setRequirementForm({ tenancy_id: '', document_type: '', instructions: '' });
      load();
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function removeRequirement(requirementId) {
    try {
      await api(`application-requirements/${requirementId}`, { method: 'DELETE' });
      toast.success('Requirement removed');
      load();
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Applications</CardTitle>
        <CardDescription>Track tenant applications and approve or decline them.</CardDescription>
      </CardHeader>
      <CardContent>
        {profile?.role === 'landlord' && (
          <div className="mb-6 space-y-3 rounded-lg border p-4">
            <div className="font-semibold text-slate-900">Tenant application document requirements</div>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div><Label>Document type</Label><Input value={requirementForm.document_type} onChange={(event) => setRequirementForm({ ...requirementForm, document_type: event.target.value })} placeholder="Payslip, ID document, landlord reference"/></div>
              <div><Label>Instructions</Label><Input value={requirementForm.instructions} onChange={(event) => setRequirementForm({ ...requirementForm, instructions: event.target.value })} placeholder="Optional guidance"/></div>
              <div className="flex items-end"><Button onClick={addRequirement} variant="outline">Add requirement</Button></div>
            </div>
            {requirements.length > 0 && <div className="space-y-2">{requirements.map((requirement) => (
              <div key={requirement.id} className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-sm">
                <div><strong>{requirement.document_type}</strong>{requirement.instructions ? ` — ${requirement.instructions}` : ''}</div>
                <Button size="sm" variant="ghost" onClick={() => removeRequirement(requirement.id)}><Trash2 className="h-3 w-3 mr-1"/>Remove</Button>
              </div>
            ))}</div>}
          </div>
        )}
        {profile?.role !== 'landlord' ? (
          <div className="space-y-4 mb-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label>Property</Label>
                <Select value={form.property_id} onValueChange={(value) => setForm({ ...form, property_id: value })}>
                  <SelectTrigger><SelectValue placeholder="Choose property"/></SelectTrigger>
                  <SelectContent>{properties.map((property) => <SelectItem key={property.id} value={property.id}>{property.address_line1}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              <div>
                <Label>Rent offer</Label>
                <Input type="number" value={form.rent_offer} onChange={(e) => setForm({ ...form, rent_offer: e.target.value })} placeholder="Amount in GBP" />
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <Label>Move-in date</Label>
                <Input type="date" value={form.move_in_date} onChange={(e) => setForm({ ...form, move_in_date: e.target.value })} />
              </div>
              <div>
                <Label>Message</Label>
                <Textarea rows={3} value={form.message} onChange={(e) => setForm({ ...form, message: e.target.value })} placeholder="Tell the landlord why you are a strong tenant." />
              </div>
            </div>
            {requirements.length > 0 && (
              <div className="rounded border p-3 text-sm">
                <div className="font-semibold">Required documents</div>
                <div className="mt-1 space-y-1 text-slate-600">{requirements.map((requirement) => (
                  <div key={requirement.id}>{requirement.document_type}{requirement.instructions ? ` — ${requirement.instructions}` : ''}</div>
                ))}</div>
              </div>
            )}
            <div><Label>Submitted document types</Label><Input value={submittedDocumentTypes} onChange={(event) => setSubmittedDocumentTypes(event.target.value)} placeholder="Payslip, ID document, landlord reference"/></div>
            <Button onClick={apply} disabled={saving} className="bg-brand-500 hover:bg-brand-600 text-white">
              {saving ? 'Submitting...' : 'Submit application'}
            </Button>
          </div>
        ) : null}

        {loading ? (
          <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading applications...</div>
        ) : applications.length === 0 ? (
          <div className="text-center py-8 text-slate-500">No applications yet.</div>
        ) : (
          <div className="space-y-4">
            {applications.map((app) => (
              <Card key={app.id} className="border-slate-200">
                <CardContent>
                  <div className="flex flex-col sm:flex-row sm:justify-between sm:items-start gap-3">
                    <div>
                      <div className="text-sm text-slate-500">{app.properties?.address_line1 || 'Property'}</div>
                      <div className="font-semibold text-slate-900">{app.applicant_name || app.applicant_email}</div>
                      <div className="text-xs text-slate-500">{app.status}</div>
                    </div>
                    <div className="text-right space-y-1">
                      <div className="text-sm text-slate-700">Rent offer: £{app.rent_offer || '—'}</div>
                      <div className="text-sm text-slate-700">Move-in: {app.move_in_date || 'TBD'}</div>
                    </div>
                  </div>
                  {app.message ? <p className="mt-3 text-sm text-slate-600">{app.message}</p> : null}
                  {profile?.role === 'landlord' && (
                    <div className="mt-4 flex gap-2 flex-wrap">
                      {['under_review','additional_info_requested','approved','rejected'].map((next) => (
                        <Button key={next} size="sm" variant={app.status === next ? 'secondary' : 'outline'} onClick={() => updateStatus(app.id, next)}>{next}</Button>
                      ))}
                    </div>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PropertyLinksTab({ api, properties }) {
  const [links, setLinks] = useState([]);
  const [loading, setLoading] = useState(true);
  const [url, setUrl] = useState('');
  const [title, setTitle] = useState('');
  const [propertyId, setPropertyId] = useState('');
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await api('property-links');
      setLinks(result.property_links || []);
    } catch (err) {
      toast.error(err.message);
    } finally { setLoading(false); }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  async function saveLink() {
    if (!url) { toast.error('Link URL required'); return; }
    setSaving(true);
    try {
      await api('property-links', { method: 'POST', body: JSON.stringify({ url, title, property_id: propertyId || null }) });
      toast.success('Link saved');
      setUrl(''); setTitle(''); setPropertyId('');
      load();
    } catch (err) { toast.error(err.message); } finally { setSaving(false); }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Saved property links</CardTitle>
        <CardDescription>Save and track property listings from any pathway. No scraping or provider keys required.</CardDescription>
      </CardHeader>
      <CardContent>
        <div className="grid gap-4 mb-6">
          <div><Label>URL</Label><Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://www.example.com/listing" /></div>
          <div><Label>Title (optional)</Label><Input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="3-bed house, London" /></div>
          <div>
            <Label>Link to property (optional)</Label>
            <Select value={propertyId} onValueChange={(value) => setPropertyId(value)}>
              <SelectTrigger><SelectValue placeholder="Select property"/></SelectTrigger>
              <SelectContent>{properties.map((property) => <SelectItem key={property.id} value={property.id}>{property.address_line1}</SelectItem>)}</SelectContent>
            </Select>
          </div>
          <Button onClick={saveLink} disabled={saving} className="bg-brand-500 hover:bg-brand-600 text-white">{saving ? 'Saving...' : 'Save link'}</Button>
        </div>
        {loading ? <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading links...</div>
          : links.length === 0 ? <div className="text-center py-8 text-slate-500">No links saved yet.</div>
          : <div className="space-y-3">{links.map((link) => (
              <Card key={link.id} className="border-slate-200">
                <CardContent>
                  <a href={link.url} target="_blank" rel="noreferrer" className="font-semibold text-brand-600 hover:underline">{link.title || link.url}</a>
                  <div className="text-xs text-slate-500">{link.url}</div>
                  {link.property_id && <div className="text-xs text-slate-500">Linked property ID: {link.property_id}</div>}
                </CardContent>
              </Card>
            ))}</div>}
      </CardContent>
    </Card>
  );
}

function PropertyGalleryTab({ properties }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Property photo gallery</CardTitle>
        <CardDescription>Browse uploaded property photos across your portfolio.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        {properties.length === 0 ? (
          <div className="text-center py-12 text-slate-500">No properties available to show photos.</div>
        ) : (
          <div className="space-y-4">
            {properties.map((property) => (
              <Card key={property.id} className="border-slate-200">
                <CardHeader>
                  <CardTitle className="text-sm font-semibold">{property.address_line1}</CardTitle>
                  <CardDescription>{[property.city, property.postcode].filter(Boolean).join(' · ')}</CardDescription>
                </CardHeader>
                <CardContent>
                  {Array.isArray(property.photo_urls) && property.photo_urls.length > 0 ? (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                      {property.photo_urls.map((url, index) => (
                        <img key={index} src={url} alt={`Property photo ${index + 1}`} onClick={() => window.open(url, '_blank', 'noopener,noreferrer')} className="h-44 w-full cursor-zoom-in rounded-lg border object-contain bg-slate-100" />
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-slate-500">No uploaded photos for this property. Use Manage photos on the property card to add them.</p>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function PaymentsTab({ api, profile, properties, tenancyId, tenantTenancies = [] }) {
  const [payments, setPayments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tenancies, setTenancies] = useState([]);
  const [form, setForm] = useState({ tenancy_id: '', amount: '', payment_date: '', rent_period: '', reference: '', proof_text: '', idempotency_key: '' });
  const [proofFile, setProofFile] = useState(null);
  const [uploadedProofPath, setUploadedProofPath] = useState('');
  const [supersedesPaymentId, setSupersedesPaymentId] = useState('');
  const [rejectionReason, setRejectionReason] = useState({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      if (profile?.role === 'tenant' && !tenancyId) {
        setPayments([]);
        setLoading(false);
        return;
      }
      const path = profile?.role === 'tenant'
        ? `payments?tenancy_id=${encodeURIComponent(tenancyId)}`
        : 'payments';
      const result = await api(path);
      setPayments(result.payments || []);
    } catch (err) {
      toast.error(err.message);
    } finally { setLoading(false); }
  }, [api, profile?.role, tenancyId]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (profile?.role !== 'tenant') {
      setTenancies([]);
      return undefined;
    }

    const activeTenancies = tenantTenancies
      .filter((tenancy) => tenancy.status === 'active')
      .filter((tenancy) => !tenancyId || tenancy.id === tenancyId)
      .map((tenancy) => ({
        ...tenancy,
        property_label: tenancy.property?.name || tenancy.property?.unit_name || tenancy.building?.name || tenancy.property?.address_line1 || 'Property',
      }));
    setTenancies(activeTenancies);
    setForm((current) => ({
      ...current,
      tenancy_id: activeTenancies.some((tenancy) => tenancy.id === tenancyId) ? tenancyId : '',
    }));
    return undefined;
  }, [profile?.role, tenantTenancies, tenancyId]);

  async function submitPayment() {
    if (!form.tenancy_id || !form.amount || !form.rent_period) { toast.error('Tenancy, amount, and rent period are required'); return; }
    if (!proofFile && !form.proof_text.trim()) { toast.error('Attach payment evidence or add a payment note'); return; }
    setSaving(true);
    try {
      let proof_path = uploadedProofPath || null;
      if (proofFile && !proof_path) {
        proof_path = (await uploadToBucket('payment-evidence', proofFile)).path;
        setUploadedProofPath(proof_path);
      }
      const idempotencyKey = form.idempotency_key || crypto.randomUUID();
      setForm((current) => ({ ...current, idempotency_key: idempotencyKey }));
      await api('payments', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          proof_path,
          idempotency_key: idempotencyKey,
          supersedes_payment_id: supersedesPaymentId || null,
        }),
      });
      toast.success('Payment evidence submitted for landlord review');
      setForm({ tenancy_id: profile?.role === 'tenant' ? tenancyId || '' : '', amount: '', payment_date: '', rent_period: '', reference: '', proof_text: '', idempotency_key: '' });
      setProofFile(null);
      setUploadedProofPath('');
      setSupersedesPaymentId('');
      load();
    } catch (err) {
      toast.error(err.message);
    } finally { setSaving(false); }
  }

  async function approve(paymentId) {
    try {
      await api(`payments/${paymentId}`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
      toast.success('Payment approved');
      load();
    } catch (err) {
      toast.error(err.message);
    }
  }

  function prepareResubmission(payment) {
    setForm({
      tenancy_id: payment.tenancy_id,
      amount: String(payment.amount),
      payment_date: '',
      rent_period: payment.rent_period || '',
      reference: payment.reference || '',
      proof_text: '',
      idempotency_key: crypto.randomUUID(),
    });
    setSupersedesPaymentId(payment.id);
    setProofFile(null);
    setUploadedProofPath('');
  }

  async function reject(paymentId) {
    const reason = String(rejectionReason[paymentId] || '').trim();
    if (!reason) {
      toast.error('A rejection reason is required');
      return;
    }

    try {
      await api(`payments/${paymentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ status: 'rejected', rejection_reason: reason }),
      });
      toast.success('Payment rejected');
      load();
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Payments</CardTitle>
        <CardDescription>
          {profile?.role === 'tenant'
          ? 'Submit rent evidence for one of your active tenancies. Evidence remains pending until your landlord reviews it.'
            : 'Review tenant payment records. Approval records a landlord confirmation; it does not verify a bank transfer.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {profile?.role === 'tenant' && (
          <div className="grid gap-4 mb-6">
            {tenancies.length === 0 ? (
              <p className="text-sm text-slate-500">No active tenancy is available for a payment record.</p>
            ) : (
              <>
                <div>
                  <Label>Tenancy</Label>
                  <Select value={form.tenancy_id} onValueChange={(tenancy_id) => setForm({ ...form, tenancy_id })}>
                    <SelectTrigger><SelectValue placeholder="Choose your tenancy"/></SelectTrigger>
                    <SelectContent>
                      {tenancies.map((tenancy) => (
                        <SelectItem key={tenancy.id} value={tenancy.id}>
                          {tenancy.property_label} · {tenancy.scope?.replace('_', ' ') || 'property'}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <div><Label>Amount (£)</Label><Input type="number" min="0.01" step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div><Label>Payment date</Label><Input type="date" value={form.payment_date} onChange={(e) => setForm({ ...form, payment_date: e.target.value })} /></div>
                  <div><Label>Reference (optional)</Label><Input value={form.reference} onChange={(e) => setForm({ ...form, reference: e.target.value })} /></div>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div><Label>Rent period</Label><Input type="date" required value={form.rent_period} onChange={(e) => setForm({ ...form, rent_period: e.target.value })} /></div>
                  <div>
                    <Label>Payment evidence</Label>
                    <Input type="file" accept="application/pdf,image/jpeg,image/png,image/webp,text/plain" onChange={(e) => {
                      const selectedFile = e.target.files?.[0] || null;
                      if (selectedFile?.size > MAX_DOCUMENT_SIZE_BYTES) {
                        e.target.value = '';
                        setProofFile(null);
                        setUploadedProofPath('');
                        toast.error(MAX_DOCUMENT_SIZE_ERROR);
                        return;
                      }
                      setProofFile(selectedFile);
                      setUploadedProofPath('');
                      setForm((current) => ({ ...current, idempotency_key: '' }));
                    }} />
                    <p className="mt-1 text-xs text-slate-500">PDF, JPG/JPEG, PNG, WebP or TXT, up to 20 MB.</p>
                  </div>
                </div>
                <div><Label>Payment note (optional)</Label><Textarea rows={3} value={form.proof_text} onChange={(e) => setForm({ ...form, proof_text: e.target.value })} /></div>
                <Button onClick={submitPayment} disabled={saving || !tenancies.some((tenancy) => tenancy.id === form.tenancy_id)} className="bg-brand-500 hover:bg-brand-600 text-white">
                  {saving ? 'Submitting...' : 'Submit payment record'}
                </Button>
              </>
            )}
          </div>
        )}
        {loading ? <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading payments...</div>
          : payments.length === 0 ? <div className="text-center py-8 text-slate-500">No payment records yet.</div>
          : <div className="space-y-3">{payments.map((payment) => (
              <Card key={payment.id} className="border-slate-200">
                <CardContent>
                  <div className="flex justify-between items-start gap-4">
                    <div>
                      <div className="text-sm text-slate-500">Tenancy {payment.tenancy_id}</div>
                      <div className="font-semibold text-slate-900">£{payment.amount}</div>
                    </div>
                    <div className="text-right text-xs text-slate-500">{payment.status} · {payment.rent_period || 'Period unavailable'}</div>
                  </div>
                  <div className="mt-2 text-sm text-slate-600">Date: {payment.payment_date || 'N/A'}</div>
                  {payment.reference ? <div className="text-sm text-slate-600">Reference: {payment.reference}</div> : null}
                  {payment.proof_file_url ? <a href={payment.proof_file_url} target="_blank" rel="noreferrer" className="mt-2 inline-block text-sm text-brand-600 hover:underline">View submitted evidence</a> : null}
                  {payment.rejection_reason ? <div className="mt-2 text-sm text-red-700">Rejection reason: {payment.rejection_reason}</div> : null}
                  {profile?.role === 'tenant' && payment.status === 'rejected' && (
                    <Button variant="outline" className="mt-3" onClick={() => prepareResubmission(payment)}>Resubmit evidence</Button>
                  )}
                  {profile?.role === 'landlord' && payment.status === 'pending' ? (
                    <div className="mt-3 space-y-2">
                      <Textarea
                        rows={2}
                        value={rejectionReason[payment.id] || ''}
                        onChange={(event) => setRejectionReason((current) => ({ ...current, [payment.id]: event.target.value }))}
                        placeholder="Rejection reason (required if rejecting)"
                      />
                      <div className="flex gap-2">
                        <Button className="bg-emerald-600 hover:bg-emerald-700 text-white" onClick={() => approve(payment.id)}>Approve payment</Button>
                        <Button variant="destructive" onClick={() => reject(payment.id)}>Reject payment</Button>
                      </div>
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            ))}</div>}
      </CardContent>
    </Card>
  );
}

function DepositsTab({ api, profile, tenancyId }) {
  const [accounts, setAccounts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [evidenceFile, setEvidenceFile] = useState(null);
  const [uploadedEvidencePath, setUploadedEvidencePath] = useState('');
  const [form, setForm] = useState({
    tenancy_id: '',
    transaction_type: 'received',
    amount: '',
    transaction_date: '',
    description: '',
    idempotency_key: '',
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const path = profile?.role === 'tenant' && tenancyId
        ? `deposits?tenancy_id=${encodeURIComponent(tenancyId)}`
        : 'deposits';
      if (profile?.role === 'tenant' && !tenancyId) {
        setAccounts([]);
        return;
      }
      const result = await api(path);
      setAccounts(result.deposits || []);
      if (profile?.role === 'landlord' && result.deposits?.length
        && !result.deposits.some((account) => account.tenancy_id === form.tenancy_id)) {
        setForm((current) => current.tenancy_id === result.deposits[0].tenancy_id
          ? current
          : { ...current, tenancy_id: result.deposits[0].tenancy_id });
      }
    } catch (error) {
      toast.error(error.message);
    } finally {
      setLoading(false);
    }
  }, [api, form.tenancy_id, profile?.role, tenancyId]);

  useEffect(() => { load(); }, [load]);

  async function recordTransaction() {
    if (!form.tenancy_id || !form.amount) {
      toast.error('Choose a tenancy and enter an amount');
      return;
    }
    setSaving(true);
    try {
      const idempotencyKey = form.idempotency_key || crypto.randomUUID();
      setForm((current) => ({ ...current, idempotency_key: idempotencyKey }));
      let evidencePath = uploadedEvidencePath || null;
      if (evidenceFile && !evidencePath) {
        evidencePath = (await uploadToBucket('payment-evidence', evidenceFile)).path;
        setUploadedEvidencePath(evidencePath);
      }
      await api('deposits', {
        method: 'POST',
        body: JSON.stringify({ ...form, idempotency_key: idempotencyKey, evidence_path: evidencePath }),
      });
      toast.success('Deposit transaction recorded');
      setForm((current) => ({ ...current, amount: '', transaction_date: '', description: '', idempotency_key: '' }));
      setEvidenceFile(null);
      setUploadedEvidencePath('');
      await load();
    } catch (error) {
      toast.error(error.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Deposit management</CardTitle>
        <CardDescription>Deposits are tracked separately from recurring rent. Recording a transaction does not imply deposit protection or legal compliance.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {profile?.role === 'landlord' && (
          <div className="grid gap-3 rounded-lg border p-4 md:grid-cols-2">
            <div className="md:col-span-2">
              <Label>Tenancy</Label>
              <Select value={form.tenancy_id} onValueChange={(tenancy_id) => setForm((current) => ({ ...current, tenancy_id, idempotency_key: '' }))}>
                <SelectTrigger><SelectValue placeholder="Choose a tenancy" /></SelectTrigger>
                <SelectContent>
                  {accounts.map((account) => (
                    <SelectItem key={account.tenancy_id} value={account.tenancy_id}>
                      {account.property_label} · Deposit £{Number(account.agreed_amount).toFixed(2)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label>Transaction type</Label>
              <Select value={form.transaction_type} onValueChange={(transaction_type) => setForm((current) => ({ ...current, transaction_type, idempotency_key: '' }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="received">Amount received</SelectItem>
                  <SelectItem value="refund">Refund</SelectItem>
                  <SelectItem value="deduction">Deduction</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div><Label>Amount (£)</Label><Input type="number" min="0.01" step="0.01" value={form.amount} onChange={(event) => setForm((current) => ({ ...current, amount: event.target.value, idempotency_key: '' }))} /></div>
            <div><Label>Transaction date</Label><Input type="date" value={form.transaction_date} onChange={(event) => setForm((current) => ({ ...current, transaction_date: event.target.value, idempotency_key: '' }))} /></div>
            <div><Label>Evidence (optional)</Label><Input type="file" accept="application/pdf,image/jpeg,image/png,image/webp,text/plain" onChange={(event) => {
              const selectedFile = event.target.files?.[0] || null;
              if (selectedFile?.size > MAX_DOCUMENT_SIZE_BYTES) {
                event.target.value = '';
                setEvidenceFile(null);
                setUploadedEvidencePath('');
                toast.error(MAX_DOCUMENT_SIZE_ERROR);
                return;
              }
              setEvidenceFile(selectedFile);
              setUploadedEvidencePath('');
              setForm((current) => ({ ...current, idempotency_key: '' }));
            }} /><p className="mt-1 text-xs text-slate-500">PDF, JPG/JPEG, PNG, WebP or TXT, up to 20 MB.</p></div>
            <div className="md:col-span-2"><Label>Notes</Label><Textarea rows={2} maxLength={2000} value={form.description} onChange={(event) => setForm((current) => ({ ...current, description: event.target.value, idempotency_key: '' }))} /></div>
            <div className="md:col-span-2"><Button onClick={recordTransaction} disabled={saving || !accounts.some((account) => account.tenancy_id === form.tenancy_id && account.agreed_amount > 0)} className="bg-brand-500 hover:bg-brand-600 text-white">{saving ? 'Saving…' : 'Record deposit transaction'}</Button></div>
            {accounts.length > 0 && !accounts.some((account) => account.tenancy_id === form.tenancy_id && account.agreed_amount > 0)
              ? <p className="text-sm text-amber-700 md:col-span-2">Set an agreed deposit amount on this tenancy before recording deposit transactions.</p>
              : null}
          </div>
        )}
        {loading ? <Loader2 className="h-5 w-5 animate-spin" /> : accounts.length === 0 ? (
          <p className="text-sm text-slate-500">No deposit information is available for this tenancy.</p>
        ) : accounts.map((account) => (
          <div key={account.tenancy_id} className="space-y-3 rounded-lg border p-4">
            <div className="font-semibold">{account.property_label}</div>
            <div className="grid gap-2 text-sm sm:grid-cols-3">
              <div>Agreed: £{Number(account.agreed_amount).toFixed(2)}</div>
              <div>Received: £{Number(account.received_amount).toFixed(2)}</div>
              <div>Outstanding: £{Number(account.outstanding_amount).toFixed(2)}</div>
            </div>
            <div className="text-xs text-slate-500">Status: {account.status} · Refunded £{Number(account.refunded_amount).toFixed(2)} · Deductions £{Number(account.deducted_amount).toFixed(2)}</div>
            {account.transactions.length === 0 ? <p className="text-xs text-slate-500">No deposit transactions recorded.</p> : (
              <div className="space-y-1">
                {account.transactions.map((transaction) => (
                  <div key={transaction.id} className="flex flex-wrap items-center justify-between gap-2 rounded border px-3 py-2 text-xs">
                    <span>{transaction.transaction_date} · {transaction.transaction_type} · £{Number(transaction.amount).toFixed(2)}{transaction.description ? ` · ${transaction.description}` : ''}</span>
                    {transaction.evidence_url ? <a href={transaction.evidence_url} target="_blank" rel="noreferrer" className="text-brand-600 hover:underline">View evidence</a> : null}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function ChatTab({ api, profile, initialTenancyId, initialParticipantId, onConversationsChange }) {
  const [conversations, setConversations] = useState([]);
  const [selectedConversationKey, setSelectedConversationKey] = useState('');
  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [messageError, setMessageError] = useState('');
  const [realtimeStatus, setRealtimeStatus] = useState('connecting');
  const selectedConversation = conversations.find((item) => item.conversation_key === selectedConversationKey);
  const selectedTenancyId = selectedConversation?.tenancy_id;
  const selectedParticipantId = selectedConversation?.participant_id;
  const selectedThreadKey = selectedConversation?.conversation_key;

  const loadConversations = useCallback(async () => {
    try {
      const result = await api('messages/conversations');
      const nextConversations = result.conversations || [];
      setConversations(nextConversations);
      setError('');
      onConversationsChange?.(nextConversations);
      return nextConversations;
    } catch (loadError) {
      setError(loadError.message || 'Unable to load conversations');
      return null;
    } finally {
      setLoading(false);
    }
  }, [api, onConversationsChange]);

  useEffect(() => { loadConversations(); }, [loadConversations]);
  useEffect(() => {
    const timer = setInterval(loadConversations, 15000);
    return () => clearInterval(timer);
  }, [loadConversations]);

  useEffect(() => {
    if (!conversations.length) {
      setSelectedConversationKey('');
      return;
    }
    if (initialTenancyId && !selectedConversationKey) {
      const requested = conversations.find((item) => item.tenancy_id === initialTenancyId
        && (!initialParticipantId || item.participant_id === initialParticipantId));
      if (requested && requested.conversation_key !== selectedConversationKey) {
        setSelectedConversationKey(requested.conversation_key);
        return;
      }
    }
    if (!conversations.some((item) => item.conversation_key === selectedConversationKey)) {
      setSelectedConversationKey(conversations[0].conversation_key);
    }
  }, [conversations, initialTenancyId, initialParticipantId, selectedConversationKey]);

  const loadMessages = useCallback(async () => {
    if (!selectedTenancyId || !selectedParticipantId) {
      setMessages([]);
      setMessagesLoading(false);
      return;
    }
    setMessagesLoading(true);
    try {
      const query = new URLSearchParams({
        tenancy_id: selectedTenancyId,
        participant_id: selectedParticipantId,
      });
      const result = await api(`messages?${query.toString()}`);
      setMessages(result.messages || []);
      setMessageError('');
      await loadConversations();
    } catch (loadError) {
      setMessageError(loadError.message || 'Unable to load this conversation');
    } finally {
      setMessagesLoading(false);
    }
  }, [api, loadConversations, selectedTenancyId, selectedParticipantId]);

  useEffect(() => { loadMessages(); }, [loadMessages]);
  useEffect(() => {
    if (!selectedThreadKey) return undefined;
    const timer = setInterval(loadMessages, 15000);
    return () => clearInterval(timer);
  }, [loadMessages, selectedThreadKey]);
  useEffect(() => {
    if (!selectedThreadKey) return undefined;
    const channel = supabase.channel(`chat-messages-${selectedThreadKey}`)
      .on('postgres_changes', {
        event: '*',
        schema: 'public',
        table: 'messages',
        filter: `tenancy_id=eq.${selectedTenancyId}`,
      }, () => {
        loadMessages();
      })
      .subscribe((status) => {
        setRealtimeStatus(status === 'SUBSCRIBED' ? 'connected' : 'unavailable');
      });
    return () => { supabase.removeChannel(channel); };
  }, [selectedTenancyId, selectedThreadKey, loadMessages]);

  async function sendMessage() {
    const content = input.trim();
    if (!selectedConversation || !content) {
      toast.error('Select a conversation and enter a message');
      return;
    }
    setSending(true);
    try {
      const result = await api('messages', {
        method: 'POST',
        body: JSON.stringify({
          tenancy_id: selectedConversation.tenancy_id,
          recipient_id: profile?.role === 'landlord'
            ? selectedConversation.participant_id
            : selectedConversation.counterpart.id,
          content,
        }),
      });
      setMessages((current) => current.some((item) => item.id === result.message.id)
        ? current
        : [...current, result.message]);
      setInput('');
      await loadConversations();
    } catch (sendError) {
      toast.error(sendError.message || 'Unable to send message');
    } finally {
      setSending(false);
    }
  }

  return (
    <Card className="flex min-h-[620px] flex-col">
      <CardHeader>
        <CardTitle>Private messages</CardTitle>
        <CardDescription>Conversations are separated by tenancy and tenant. Historical tenancy messages remain available.</CardDescription>
      </CardHeader>
      <CardContent className="grid min-h-0 flex-1 gap-4 lg:grid-cols-[minmax(240px,1fr)_2fr]">
        <div className="space-y-2 overflow-y-auto">
          {loading ? <div className="flex items-center gap-2 py-4 text-sm text-slate-500"><Loader2 className="h-4 w-4 animate-spin"/>Loading conversations…</div>
            : error ? <div className="space-y-2 text-sm text-red-700"><p>{error}</p><Button size="sm" variant="outline" onClick={loadConversations}>Retry</Button></div>
              : conversations.length === 0 ? <p className="py-6 text-center text-sm text-slate-500">No eligible tenancy conversations yet. Draft tenancies are not shown.</p>
                : conversations.map((conversation) => (
                  <button
                    type="button"
                    key={conversation.conversation_key}
                    onClick={() => setSelectedConversationKey(conversation.conversation_key)}
                    className={`w-full rounded-lg border p-3 text-left ${selectedConversationKey === conversation.conversation_key ? 'border-brand-500 bg-brand-50' : 'bg-white hover:bg-slate-50'}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="font-semibold">{conversation.counterpart.name}</span>
                      {conversation.unread_count > 0 && <Badge>{conversation.unread_count} unread</Badge>}
                    </div>
                    <div className="mt-1 text-xs text-slate-600">{conversation.property_label}</div>
                    <div className="mt-1 text-[11px] capitalize text-slate-500">{conversation.tenancy_status} tenancy</div>
                    <div className="mt-2 truncate text-xs text-slate-500">{conversation.latest_message?.content || 'No messages yet'}</div>
                    {conversation.latest_message?.created_at && <div className="mt-1 text-[11px] text-slate-400">{new Date(conversation.latest_message.created_at).toLocaleString()}</div>}
                  </button>
                ))}
        </div>
        {!selectedConversation ? <div className="flex items-center justify-center rounded-lg border p-6 text-center text-sm text-slate-500">Choose a landlord or tenant conversation.</div>
          : <div className="flex min-h-0 flex-col gap-3 rounded-lg border p-3">
            <div className="border-b pb-3">
              <div className="font-semibold">{selectedConversation.counterpart.name}</div>
              <div className="text-sm text-slate-500">{selectedConversation.property_label} · {selectedConversation.tenancy_status} tenancy</div>
              <div className="text-xs text-slate-500">{realtimeStatus === 'connected' ? 'Live updates connected' : 'Live updates unavailable; checking for messages regularly'}</div>
            </div>
            {messageError && <div role="alert" className="flex items-center justify-between gap-2 text-sm text-red-700"><span>{messageError}</span><Button size="sm" variant="outline" onClick={loadMessages}>Retry</Button></div>}
            <div className="min-h-[280px] flex-1 space-y-3 overflow-y-auto px-1" aria-live="polite">
              {messagesLoading && messages.length === 0 ? <div className="flex justify-center py-8"><Loader2 className="h-5 w-5 animate-spin"/></div>
                : messages.length === 0 ? <div className="py-12 text-center text-sm text-slate-500">No messages in this conversation yet.</div>
                  : messages.map((message) => {
                    const isMine = message.sender_id === profile?.id;
                    return <div key={message.id} className={`flex ${isMine ? 'justify-end' : 'justify-start'}`}>
                      <div className={`max-w-[85%] rounded-2xl p-3 ${isMine ? 'bg-brand-500 text-white' : 'bg-slate-100 text-slate-900'}`}>
                        <div className="mb-1 text-xs font-medium">{isMine ? 'You' : message.sender_name || 'Conversation participant'}</div>
                        <div className="whitespace-pre-wrap text-sm">{message.content}</div>
                        <div className="mt-2 text-right text-[11px] opacity-75">{new Date(message.created_at).toLocaleString()}{isMine && message.read_at ? ' · Read' : ''}</div>
                      </div>
                    </div>;
                  })}
            </div>
            <div className="grid gap-2 border-t pt-3">
              <Textarea rows={3} maxLength={5000} value={input} onChange={(event) => setInput(event.target.value)} placeholder="Write a private message…" />
              <div className="flex justify-end">
                <Button onClick={sendMessage} disabled={sending || !input.trim()} className="bg-brand-500 text-white hover:bg-brand-600">
                  {sending ? 'Sending…' : 'Send message'}
                </Button>
              </div>
            </div>
          </div>}
      </CardContent>
    </Card>
  );
}

function Dashboard({ user, profile, onSignOut, loc, updateLoc }) {
  const router = useRouter();
  const lang = loc?.language || 'en';
  const [properties, setProperties] = useState([]);
  const [buildings, setBuildings] = useState([]);
  const [portfolio, setPortfolio] = useState(() => summarizeLandlordPortfolio({}));
  const [activity, setActivity] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [messageConversations, setMessageConversations] = useState([]);
  const [chatTarget, setChatTarget] = useState({ tenancyId: '', participantId: '', requestId: 0 });
  const [landlordTenancies, setLandlordTenancies] = useState([]);
  const [tenantTenancies, setTenantTenancies] = useState([]);
  const [selectedTenancyId, setSelectedTenancyId] = useState('');
  const [activeTab, setActiveTab] = useState(profile?.role === 'landlord' ? 'dashboard' : 'tenant-dashboard');
  const [planInfo, setPlanInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [switchingRole, setSwitchingRole] = useState(false);
  const unreadMessageCount = messageConversations.reduce((sum, item) => sum + Number(item.unread_count || 0), 0);

  const refreshMessageConversations = useCallback(async () => {
    try {
      const result = await api('messages/conversations');
      setMessageConversations(result.conversations || []);
    } catch (error) {
      console.error('Failed to refresh message conversations', error);
    }
  }, []);
  const refreshNotifications = useCallback(async () => {
    if (profile?.role !== 'landlord') return;
    try {
      const result = await api('notifications');
      setNotifications(result.notifications || []);
    } catch (error) {
      console.error('Failed to refresh dashboard notifications', error);
    }
  }, [profile?.role]);

  const roleLabel = profile?.role === 'landlord'
    ? t('landlord', lang)
    : profile?.role === 'tenant'
      ? t('tenant', lang)
      : profile?.role;
  const hasMultipleRoles = (profile?.roles || []).length > 1;

  async function switchRole() {
    const nextRole = profile?.role === 'landlord' ? 'tenant' : 'landlord';
    setSwitchingRole(true);
    try {
      await api('me/role', { method: 'POST', body: JSON.stringify({ role: nextRole }) });
      window.location.reload();
    } catch (error) {
      toast.error(error.message || 'Could not switch account role');
      setSwitchingRole(false);
    }
  }

  const loadPlanInfo = useCallback(async () => {
    if (profile?.role !== 'landlord') return;
    try {
      const plan = await api('user/plan');
      setPlanInfo(plan);
    } catch (e) {
      console.error('Failed to load plan info', e);
    }
  }, [profile?.role]);

  const loadAll = useCallback(async () => {
    try {
      const [pr, buildingResult] = await Promise.all([
        api('properties'),
        profile?.role === 'landlord' ? api('buildings') : Promise.resolve({ buildings: [] }),
      ]);
      setProperties(pr.properties || []);
      setBuildings(buildingResult.buildings || []);
      if (profile?.role === 'landlord') {
        const [tenancyResult, comp, maintenanceResult, inspectionResult, activityResult, notificationResult] = await Promise.all([
          api('tenancies'),
          api('compliance'),
          api('maintenance'),
          api('inspections'),
          api('activity-logs'),
          api('notifications'),
        ]);
        setLandlordTenancies(tenancyResult.tenancies || []);
        setPortfolio(summarizeLandlordPortfolio({
          properties: pr.properties || [],
          buildings: buildingResult.buildings || [],
          tenancies: tenancyResult.tenancies || [],
          maintenance: maintenanceResult.maintenance_requests || [],
          inspections: inspectionResult.inspections || [],
          compliance: comp.compliance || [],
        }));
        setActivity(activityResult.activity_logs || []);
        setNotifications(notificationResult.notifications || []);
        setTenantTenancies([]);
      } else {
        const result = await api('tenant/tenancies');
        const linkedTenancies = result.tenancies || [];
        setTenantTenancies(linkedTenancies);
        setSelectedTenancyId((current) => selectTenantTenancy(linkedTenancies, current)?.id || '');
        setActivity([]);
        setNotifications([]);
      }
    } catch (e) { toast.error(e.message); }
    setLoading(false);
  }, [profile?.role]);
  useEffect(() => { loadAll(); loadPlanInfo(); }, [loadAll, loadPlanInfo]);
  useEffect(() => {
    refreshMessageConversations();
    const timer = setInterval(refreshMessageConversations, 30000);
    return () => clearInterval(timer);
  }, [refreshMessageConversations]);
  useEffect(() => {
    if (profile?.role !== 'landlord') return undefined;
    let channel = null;
    let active = true;
    (async () => {
      const { data: { session } } = await supabase.auth.getSession();
      if (!active || !session?.user?.id) return;
      channel = supabase.channel(`dashboard-notifications-${session.user.id}`)
        .on('postgres_changes', {
          event: 'INSERT',
          schema: 'public',
          table: 'notifications',
          filter: `user_id=eq.${session.user.id}`,
        }, refreshNotifications)
        .subscribe();
    })();
    const timer = setInterval(refreshNotifications, 30000);
    return () => {
      active = false;
      clearInterval(timer);
      if (channel) supabase.removeChannel(channel);
    };
  }, [profile?.role, refreshNotifications]);
  const propertyHierarchy = buildPropertyHierarchy(properties, buildings);
  const selectedTenantTenancy = selectTenantTenancy(tenantTenancies, selectedTenancyId);
  const selectedTenantProperties = selectedTenantTenancy
    ? selectedTenantTenancy.property_id
      ? properties.filter((property) => property.id === selectedTenantTenancy.property_id)
      : selectedTenantTenancy.building_id
        ? properties.filter((property) => property.building_id === selectedTenantTenancy.building_id)
        : []
    : [];

  function navigateToTab(tab, item) {
    if (tab === 'chat' && item) {
      const details = item.data || item;
      setChatTarget({
        tenancyId: details.tenancy_id || '',
        participantId: details.participant_id || (profile?.role === 'landlord' ? details.sender_id || '' : ''),
        requestId: chatTarget.requestId + 1,
      });
    }
    setActiveTab(tab);
  }

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950">
      <nav className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
        <div className="container mx-auto flex h-20 items-center justify-between px-6">
          <div className="flex items-center gap-2">
            <Link href="/" aria-label="Home">
              <img src="/logo.png" alt="HomeProof" className="h-24 w-auto scale-150 origin-left"/>
            </Link>
            <div className="flex flex-col gap-1">
              <Badge variant="outline" className="ml-2 capitalize">{roleLabel}</Badge>
            </div>
          </div>
          <div className="hidden md:flex items-center gap-2">
            <span className="text-sm text-slate-600 dark:text-slate-400 hidden sm:inline">{user.email}</span>
            {hasMultipleRoles && (
              <Button variant="outline" size="sm" onClick={switchRole} disabled={switchingRole}>
                {switchingRole ? 'Switching...' : `Switch to ${profile.role === 'landlord' ? 'tenant' : 'landlord'}`}
              </Button>
            )}
            <SettingsDialog loc={loc} onUpdate={updateLoc}/>
            <ThemeToggle/>
            <Button variant="outline" size="sm" onClick={onSignOut}><LogOut className="h-4 w-4 mr-1"/>{t('signOut', lang)}</Button>
          </div>
          <div className="md:hidden flex items-center gap-2">
            <ThemeToggle/>
            <Sheet>
              <SheetTrigger asChild>
                <Button variant="outline" size="icon"><Menu className="h-5 w-5"/></Button>
              </SheetTrigger>
              <SheetContent side="right" className="w-72">
                <div className="flex flex-col gap-4 mt-8">
                  <div className="text-sm text-slate-700 dark:text-slate-300 truncate">{user.email}</div>
                  <Badge variant="outline" className="w-fit capitalize">{profile?.role}</Badge>
                  <div className="border-t pt-4 space-y-3">
                    {hasMultipleRoles && (
                      <Button variant="outline" className="w-full" onClick={switchRole} disabled={switchingRole}>
                        {switchingRole ? 'Switching...' : `Switch to ${profile.role === 'landlord' ? 'tenant' : 'landlord'}`}
                      </Button>
                    )}
                    <SettingsDialog loc={loc} onUpdate={updateLoc}/>
                    <Button variant="outline" className="w-full" onClick={onSignOut}><LogOut className="h-4 w-4 mr-1"/>{t('signOut', lang)}</Button>
                  </div>
                </div>
              </SheetContent>
            </Sheet>
          </div>
        </div>
      </nav>

      <div className="container mx-auto px-6 py-8">
        <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold text-slate-900 dark:text-slate-100">{t('welcome', lang)}, {profile?.name || user.email.split('@')[0]}</h1>
            <p className="text-slate-600 dark:text-slate-400 text-sm">{t('dashboardSubtitle', lang)}</p>
          </div>
          {planInfo && profile?.role === 'landlord' && (
            <>
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-900/90 px-4 py-3 shadow-sm text-sm text-slate-700 dark:text-slate-200">
                <div className="font-semibold text-slate-900 dark:text-slate-100">Plan: {planInfo.plan}</div>
                <div className="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2 text-xs text-slate-600 dark:text-slate-400">
                  <div>Properties: {properties.length}/{planInfo.max_properties ?? '∞'}</div>
                  <div>AI runs: {planInfo.ai_runs_used_this_month}/{planInfo.max_ai_runs_per_month ?? '∞'} this month</div>
                </div>
              </div>
              {(planInfo.status !== 'active' || (planInfo.current_period_end && new Date(planInfo.current_period_end) < new Date())) && (
                <div className="rounded-2xl border border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-200 px-4 py-3 mt-3 text-sm">
                  <div className="font-semibold">Subscription notice</div>
                  <p className="mt-1 text-sm text-amber-700 dark:text-amber-200">
                    Your paid subscription has expired or is no longer active. You are currently on the Free plan, which keeps existing properties visible but limits new property creation and AI usage to the free tier.
                  </p>
                  {planInfo.cancel_at_period_end && planInfo.current_period_end && new Date(planInfo.current_period_end) > new Date() && (
                    <p className="mt-1 text-sm text-amber-700 dark:text-amber-200">
                      Your subscription will end on {new Date(planInfo.current_period_end).toLocaleDateString()}.
                    </p>
                  )}
                </div>
              )}
            </>
          )}
        </div>

        {profile?.role === 'tenant' && (
          <div className="mb-5 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <Label htmlFor="selected-tenant-tenancy">Viewing tenancy</Label>
              <p className="text-xs text-slate-500">Each property, rent and shared record is scoped to this relationship.</p>
            </div>
            {tenantTenancies.length ? (
              <Select value={selectedTenantTenancy?.id || ''} onValueChange={setSelectedTenancyId}>
                <SelectTrigger id="selected-tenant-tenancy" className="w-full sm:max-w-md"><SelectValue placeholder="Select a tenancy"/></SelectTrigger>
                <SelectContent>
                  {tenantTenancies.map((tenancy) => (
                    <SelectItem key={tenancy.id} value={tenancy.id}>
                      {[tenancy.property?.name || tenancy.property?.unit_name || tenancy.building?.name || tenancy.property?.address_line1 || 'Tenancy', tenancy.landlord?.name, tenancy.status].filter(Boolean).join(' · ')}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            ) : <p className="text-sm text-slate-500">No current or historical tenancies are linked to this account.</p>}
          </div>
        )}

        <Tabs value={activeTab} onValueChange={setActiveTab}>
          <TabsList className="mb-6 flex-wrap h-auto">
            {profile?.role === 'landlord' ? (
              <>
                <TabsTrigger value="dashboard"><Home className="h-4 w-4 mr-2"/>Dashboard</TabsTrigger>
                <TabsTrigger value="properties"><Building2 className="h-4 w-4 mr-2"/>Properties</TabsTrigger>
                <TabsTrigger value="buildings"><Building2 className="h-4 w-4 mr-2"/>Buildings &amp; Rooms</TabsTrigger>
                <TabsTrigger value="tenancies"><FileText className="h-4 w-4 mr-2"/>Tenancies</TabsTrigger>
                <TabsTrigger value="rent-ledger"><Calendar className="h-4 w-4 mr-2"/>Rent &amp; Payments</TabsTrigger>
                <TabsTrigger value="maintenance"><Wrench className="h-4 w-4 mr-2"/>Maintenance</TabsTrigger>
                <TabsTrigger value="documents"><FileText className="h-4 w-4 mr-2"/>Documents</TabsTrigger>
                <TabsTrigger value="compliance"><ShieldCheck className="h-4 w-4 mr-2"/>Compliance</TabsTrigger>
                <TabsTrigger value="inventory"><Bot className="h-4 w-4 mr-2"/>AI Tools</TabsTrigger>
                <TabsTrigger value="contract"><FileText className="h-4 w-4 mr-2"/>Contract analysis</TabsTrigger>
                <TabsTrigger value="applications"><Mail className="h-4 w-4 mr-2"/>Applications</TabsTrigger>
                <TabsTrigger value="notices"><Bell className="h-4 w-4 mr-2"/>Notices</TabsTrigger>
                <TabsTrigger value="issues"><Wrench className="h-4 w-4 mr-2"/>Issues</TabsTrigger>
                <TabsTrigger value="damage"><Camera className="h-4 w-4 mr-2"/>Damage comparison</TabsTrigger>
                <TabsTrigger value="rent"><Calendar className="h-4 w-4 mr-2"/>Rent estimates</TabsTrigger>
                <TabsTrigger value="copilot"><Bot className="h-4 w-4 mr-2"/>AI Co-Pilot</TabsTrigger>
                <TabsTrigger value="disputes"><FileText className="h-4 w-4 mr-2"/>Disputes</TabsTrigger>
                <TabsTrigger value="chat"><MessageSquare className="h-4 w-4 mr-2"/>Messages{unreadMessageCount > 0 ? <Badge className="ml-2">{unreadMessageCount}</Badge> : null}</TabsTrigger>
                <TabsTrigger value="notifications"><Bell className="h-4 w-4 mr-2"/>Notifications</TabsTrigger>
                <TabsTrigger value="audit"><ShieldCheck className="h-4 w-4 mr-2"/>Audit log</TabsTrigger>
                <TabsTrigger value="settings"><Mail className="h-4 w-4 mr-2"/>Settings</TabsTrigger>
              </>
            ) : (
              <>
                <TabsTrigger value="tenant-dashboard"><Home className="h-4 w-4 mr-2"/>Dashboard</TabsTrigger>
                <TabsTrigger value="properties"><Building2 className="h-4 w-4 mr-2"/>My Property</TabsTrigger>
                <TabsTrigger value="tenant-tenancy"><FileText className="h-4 w-4 mr-2"/>My Tenancy</TabsTrigger>
                <TabsTrigger value="rent-ledger"><Calendar className="h-4 w-4 mr-2"/>My Rent</TabsTrigger>
                <TabsTrigger value="maintenance"><Wrench className="h-4 w-4 mr-2"/>My Maintenance</TabsTrigger>
                <TabsTrigger value="documents"><FileText className="h-4 w-4 mr-2"/>My Documents</TabsTrigger>
                <TabsTrigger value="notices"><Bell className="h-4 w-4 mr-2"/>My Notices</TabsTrigger>
                <TabsTrigger value="tenant-inventory"><Camera className="h-4 w-4 mr-2"/>My Inventory</TabsTrigger>
                <TabsTrigger value="chat"><MessageSquare className="h-4 w-4 mr-2"/>Messages{unreadMessageCount > 0 ? <Badge className="ml-2">{unreadMessageCount}</Badge> : null}</TabsTrigger>
                <TabsTrigger value="notifications"><Bell className="h-4 w-4 mr-2"/>Notifications</TabsTrigger>
                <TabsTrigger value="profile"><Mail className="h-4 w-4 mr-2"/>My Profile</TabsTrigger>
              </>
            )}
          </TabsList>
          {profile?.role === 'landlord' && (
            <TabsContent value="dashboard">
              {loading ? <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin"/></div> : (
                <LandlordOverview
                  portfolio={portfolio}
                  properties={properties}
                  buildings={buildings}
                  activity={activity}
                  notifications={notifications}
                  conversations={messageConversations}
                  onOpenTenancies={() => setActiveTab('tenancies')}
                  onOpenMessages={() => setActiveTab('chat')}
                  loc={loc}
                />
              )}
            </TabsContent>
          )}
          <TabsContent value="properties">
            {profile?.role === 'tenant' ? <TenantPropertyPanel api={api} tenancy={selectedTenantTenancy}/> : (
            <>
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-lg font-semibold">{profile?.role === 'tenant' ? 'My Property' : t('properties', lang)}</h2>
              {profile?.role === 'landlord' && (
                <div className="flex flex-wrap items-center gap-3">
                  <PropertyCreateDialog onCreated={loadAll} planInfo={planInfo} currentCount={properties.length}/>
                  <RemovePropertyDialog properties={properties} onRemoved={loadAll}/>
                </div>
              )}
            </div>
            {loading ? (
              <div className="flex items-center justify-center py-12 text-slate-500"><Loader2 className="h-5 w-5 animate-spin mr-2"/>Loading...</div>
            ) : properties.length === 0 && !(profile?.role === 'landlord' && buildings.length > 0) ? (
              <Card><CardContent className="py-12 text-center text-slate-500">
                <Building2 className="h-12 w-12 mx-auto mb-3 text-slate-300"/>
                <p>{profile?.role === 'landlord' ? 'No properties yet. Add your first one above.' : 'You have no linked property yet. Ask your landlord to add you to a tenancy.'}</p>
              </CardContent></Card>
            ) : profile?.role === 'landlord' ? (
              <div className="space-y-6">
                {propertyHierarchy.standaloneProperties.length > 0 && (
                  <section>
                    <h3 className="mb-3 text-sm font-semibold text-slate-700 dark:text-slate-300">Standalone properties</h3>
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                      {propertyHierarchy.standaloneProperties.map((property) => (
                        <PropertyCard key={property.id} property={property} onChanged={loadAll} loc={loc} profile={profile}/>
                      ))}
                    </div>
                  </section>
                )}
                {propertyHierarchy.buildings.map((building) => (
                  <section key={building.id} className="rounded-xl border bg-white p-4 dark:bg-slate-900">
                    <h3 className="mb-3 font-semibold">{building.name || building.address_line1}</h3>
                    <p className="mb-3 text-xs text-slate-500">{building.address_line1}{building.city ? ` · ${building.city}` : ''}{building.postcode ? ` · ${building.postcode}` : ''}</p>
                    {building.units.length > 0 ? (
                      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                        {building.units.map((property) => (
                          <PropertyCard
                            key={property.id}
                            property={property}
                            onChanged={loadAll}
                            loc={loc}
                            profile={profile}
                            duplicateUnitLabel={hasDuplicateUnitLabel(building.units, property.unit_name || property.name, property.id)}
                          />
                        ))}
                      </div>
                    ) : <p className="text-sm text-slate-500">No active flats or units yet.</p>}
                  </section>
                ))}
                {propertyHierarchy.orphanedUnits.length > 0 && (
                  <section className="rounded border border-amber-300 bg-amber-50 p-4 text-sm text-amber-900">
                    <h3 className="mb-3 font-semibold">Units with an unavailable parent building</h3>
                    <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                      {propertyHierarchy.orphanedUnits.map((property) => (
                        <PropertyCard key={property.id} property={property} onChanged={loadAll} loc={loc} profile={profile}/>
                      ))}
                    </div>
                  </section>
                )}
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {properties.map((property) => <PropertyCard key={property.id} property={property} onChanged={loadAll} loc={loc} profile={profile}/>)}
              </div>
            )}
            </>
            )}
          </TabsContent>

          {profile?.role === 'landlord' && (
            <>
              <TabsContent value="buildings">
                <BuildingAndRoomManager api={api} properties={properties} onChanged={loadAll}/>
              </TabsContent>
              <TabsContent value="tenancies">
                <LandlordTenanciesTab api={api} properties={properties} onChanged={loadAll} />
              </TabsContent>
            </>
          )}
          {profile?.role === 'landlord' && <TabsContent value="inventory"><AIInventoryTool properties={properties} loc={loc}/></TabsContent>}
          <TabsContent value="contract">
            <div className="space-y-6">
              <AgreementWorkflow api={api} profile={profile} properties={properties}/>
              <AIContractTool api={api} properties={properties}/>
            </div>
          </TabsContent>
          <TabsContent value="damage"><AIDamageDetector properties={properties} loc={loc}/></TabsContent>
          <TabsContent value="rent"><AIRentEstimator properties={properties} loc={loc} api={api}/></TabsContent>
          <TabsContent value="copilot"><AICoPilot loc={loc} api={api}/></TabsContent>
          <TabsContent value="disputes"><AIDisputeBuilder properties={properties} loc={loc} api={api}/></TabsContent>
          <TabsContent value="applications"><ApplicationsTab api={api} profile={profile} properties={properties} /></TabsContent>
          <TabsContent value="notices">
            <NoticesTab api={api} profile={profile} tenancies={profile?.role === 'landlord'
              ? landlordTenancies
              : tenantTenancies} />
          </TabsContent>
          <TabsContent value="chat"><ChatTab
            key={chatTarget.requestId}
            api={api}
            profile={profile}
            initialTenancyId={chatTarget.tenancyId}
            initialParticipantId={chatTarget.participantId}
            onConversationsChange={setMessageConversations}
          /></TabsContent>
          <TabsContent value="notifications"><NotificationsTab api={api} role={profile?.role} onNavigate={navigateToTab}/></TabsContent>
          <TabsContent value="tenant-dashboard">
            {selectedTenantTenancy ? <TenantPersonalDashboard api={api} tenancy={selectedTenantTenancy} messageConversations={messageConversations} onNavigate={navigateToTab}/> : <Card><CardContent className="py-12 text-center text-slate-500">Your tenant dashboard will appear when a landlord links an active or historical tenancy to your account.</CardContent></Card>}
          </TabsContent>
          <TabsContent value="tenant-tenancy">
            <TenantTenanciesPanel tenancy={selectedTenantTenancy} onNavigate={navigateToTab}/>
          </TabsContent>
          {profile?.role === 'tenant' && (
            <TabsContent value="tenant-agreements">
              <div className="mb-3"><Button size="sm" variant="outline" onClick={() => setActiveTab('tenant-tenancy')}>Back to My Tenancy</Button></div>
              <AgreementWorkflow api={api} profile={profile} properties={selectedTenantProperties} tenantTenancyId={selectedTenantTenancy?.id}/>
            </TabsContent>
          )}
          {profile?.role === 'tenant' && <TabsContent value="tenant-inventory"><TenantInventoriesTab api={api} tenancyId={selectedTenantTenancy?.id}/></TabsContent>}
          <TabsContent value="rent-ledger">
            <div className="space-y-4">
              <RentLedgerTab api={api} role={profile?.role} tenancyId={selectedTenantTenancy?.id}/>
              <DepositsTab api={api} profile={profile} tenancyId={selectedTenantTenancy?.id}/>
              <ReceiptsTab api={api} profile={profile} tenancyId={selectedTenantTenancy?.id}/>
              <PaymentsTab api={api} profile={profile} properties={properties} tenancyId={selectedTenantTenancy?.id} tenantTenancies={tenantTenancies}/>
            </div>
          </TabsContent>
          <TabsContent value="documents"><DocumentsTab api={api} profile={profile} properties={profile?.role === 'tenant' ? selectedTenantProperties : properties} tenantTenancyId={selectedTenantTenancy?.id}/></TabsContent>
          <TabsContent value="maintenance"><MaintenanceTab api={api} profile={profile} properties={profile?.role === 'tenant' ? selectedTenantProperties : properties} tenancyId={selectedTenantTenancy?.id} tenancy={selectedTenantTenancy}/></TabsContent>
          {profile?.role === 'tenant' && <TabsContent value="profile"><ProfileTab api={api} profile={profile} /></TabsContent>}
          {profile?.role === 'landlord' && <TabsContent value="settings"><ProfileTab api={api} profile={profile} /></TabsContent>}
          <TabsContent value="issues"><IssuesTab properties={properties} profile={profile}/></TabsContent>
          {profile?.role === 'landlord' && <TabsContent value="compliance"><ComplianceTab api={api} properties={properties}/></TabsContent>}
          {profile?.role === 'landlord' && <TabsContent value="audit"><AuditLogTab api={api}/></TabsContent>}
        </Tabs>
      </div>
      <div className="fixed right-6 bottom-6 z-50 flex flex-col items-end">
        <Button onClick={() => setCopilotOpen((open) => !open)} className="rounded-full bg-violet-600 p-4 shadow-2xl shadow-violet-500/20 text-white hover:bg-violet-700">
          <Bot className="h-5 w-5"/>
          <span className="sr-only">Toggle AI assistant</span>
        </Button>
      </div>
      {copilotOpen ? (
        <div className="fixed right-6 bottom-24 z-50 w-[380px] h-[620px] rounded-3xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-950 overflow-hidden">
          <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 dark:border-slate-800">
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-slate-100">
              <Bot className="h-4 w-4 text-violet-600"/> AI assistant
            </div>
            <Button variant="ghost" size="icon" onClick={() => setCopilotOpen(false)}><X className="h-4 w-4"/></Button>
          </div>
          <div className="h-[calc(100%-52px)] overflow-hidden">
            <AICoPilot loc={loc} api={api}/>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function DocumentsTab({ api, profile, properties, tenantTenancyId }) {
  const [documents, setDocuments] = useState([]);
  const [tenancies, setTenancies] = useState([]);
  const [filterTenancyId, setFilterTenancyId] = useState(tenantTenancyId || '');
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({
    name: '',
    document_type: 'other',
    property_id: '',
    tenancy_id: '',
    room_id: '',
    communal_area_id: '',
    description: '',
    raw_text: '',
  });
  const [file, setFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [metadata, setMetadata] = useState(null);
  const [rooms, setRooms] = useState([]);
  const [communalAreas, setCommunalAreas] = useState([]);
  const [shareDrafts, setShareDrafts] = useState({});
  const [actionInProgress, setActionInProgress] = useState({});
  const uploadRequestId = useRef(null);

  const loadTenancies = useCallback(async () => {
    try {
      const path = profile?.role === 'tenant' ? 'tenant/tenancies' : 'tenancies';
      const result = await api(path);
      setTenancies(result.tenancies || []);
    } catch (err) {
      toast.error(err.message);
    }
  }, [api, profile?.role]);

  useEffect(() => { loadTenancies(); }, [loadTenancies]);

  useEffect(() => {
    if (tenantTenancyId) setFilterTenancyId(tenantTenancyId);
  }, [tenantTenancyId]);

  useEffect(() => {
    if (profile?.role === 'tenant' && tenantTenancyId) {
      setForm((current) => current.tenancy_id
        ? current
        : { ...current, tenancy_id: tenantTenancyId });
    }
  }, [profile?.role, tenantTenancyId]);

  useEffect(() => {
    let active = true;
    async function loadAssociations() {
      if (!form.property_id) {
        setRooms([]);
        setCommunalAreas([]);
        return;
      }
      try {
        const [roomResult, areaResult] = await Promise.all([
          api(`rooms?property_id=${encodeURIComponent(form.property_id)}`),
          api(`communal-areas?property_id=${encodeURIComponent(form.property_id)}`),
        ]);
        if (active) {
          setRooms((roomResult.rooms || []).filter((room) => room.property_id === form.property_id));
          setCommunalAreas(areaResult.communal_areas || []);
        }
      } catch (err) {
        if (active) toast.error(err.message);
      }
    }
    loadAssociations();
    return () => { active = false; };
  }, [api, form.property_id]);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    try {
      const path = filterTenancyId ? `documents?tenancy_id=${encodeURIComponent(filterTenancyId)}` : 'documents';
      const result = await api(path);
      setDocuments(result.documents || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, filterTenancyId]);

  useEffect(() => { loadDocuments(); }, [loadDocuments]);

  async function uploadDocument() {
    if (!form.name || !file) {
      toast.error('Name and file are required.');
      return;
    }
    if (file.size > MAX_DOCUMENT_SIZE_BYTES) {
      toast.error(MAX_DOCUMENT_SIZE_ERROR);
      return;
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const fileValidationError = validateDocumentUpload({ mimeType: file.type, size: file.size, bytes });
    if (fileValidationError) {
      toast.error(fileValidationError);
      return;
    }
    if (profile?.role === 'tenant' && !form.tenancy_id) {
      toast.error('Select the tenancy this document belongs to.');
      return;
    }
    setSaving(true);
    try {
      if (!uploadRequestId.current) uploadRequestId.current = crypto.randomUUID();
      const uploaded = await uploadToBucket('documents', file);
      const result = await api('documents', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          file_path: uploaded.path,
          original_filename: sanitizeOriginalFilename(file.name),
          request_id: uploadRequestId.current,
        }),
      });
      uploadRequestId.current = null;
      toast.success(result.duplicate ? 'This document upload was already saved.' : 'Document uploaded privately.');
      setFile(null);
      setForm({
        name: '',
        document_type: 'other',
        property_id: '',
        tenancy_id: profile?.role === 'tenant' ? filterTenancyId : '',
        room_id: '',
        communal_area_id: '',
        description: '',
        raw_text: '',
      });
      setMetadata(null);
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function extractMetadata() {
    if (!form.raw_text.trim()) {
      toast.error('Paste text or document content to extract metadata.');
      return;
    }
    setSaving(true);
    try {
      const result = await api('documents/extract', {
        method: 'POST',
        body: JSON.stringify({ document_type: form.document_type, raw_text: form.raw_text }),
      });
      setMetadata(result.metadata || {});
      toast.success('Metadata extracted');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function reviewDocument(documentId, reviewStatus, reviewComment = '') {
    try {
      await api(`documents/${documentId}/review`, {
        method: 'PATCH',
        body: JSON.stringify({ review_status: reviewStatus, review_comment: reviewComment }),
      });
      toast.success(reviewStatus === 'approved' ? 'Document approved' : 'Document review recorded');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function replaceDocument(documentId, replacementFile) {
    if (!replacementFile) return;
    try {
      const bytes = new Uint8Array(await replacementFile.arrayBuffer());
      const fileValidationError = validateDocumentUpload({
        mimeType: replacementFile.type,
        size: replacementFile.size,
        bytes,
      });
      if (fileValidationError) throw new Error(fileValidationError);
      const uploaded = await uploadToBucket('documents', replacementFile);
      await api(`documents/${documentId}`, {
        method: 'PATCH',
        body: JSON.stringify({
          file_path: uploaded.path,
          original_filename: sanitizeOriginalFilename(replacementFile.name),
        }),
      });
      toast.success('Replacement submitted for review');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    }
  }

  function setShareDraft(documentId, update) {
    setShareDrafts((current) => ({
      ...current,
      [documentId]: { ...(current[documentId] || { tenancy_id: '', recipient_ids: [] }), ...update },
    }));
  }

  async function shareDocument(documentId, tenancyId, recipientIds) {
    setActionInProgress((current) => ({ ...current, [documentId]: true }));
    try {
      await api(`documents/${documentId}/share`, {
        method: 'POST',
        body: JSON.stringify({ tenancy_id: tenancyId, recipient_ids: recipientIds }),
      });
      toast.success('Document shared with the selected occupants.');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setActionInProgress((current) => ({ ...current, [documentId]: false }));
    }
  }

  async function submitDocument(documentId, tenancyId) {
    setActionInProgress((current) => ({ ...current, [documentId]: true }));
    try {
      await api(`documents/${documentId}/share`, {
        method: 'POST',
        body: JSON.stringify({ tenancy_id: tenancyId }),
      });
      toast.success('Document submitted to the linked landlord for review.');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setActionInProgress((current) => ({ ...current, [documentId]: false }));
    }
  }

  async function revokeShare(documentId, shareId) {
    setActionInProgress((current) => ({ ...current, [documentId]: true }));
    try {
      await api(`documents/${documentId}/revoke`, {
        method: 'POST',
        body: JSON.stringify({ share_id: shareId }),
      });
      toast.success('Sharing revoked. The history is retained.');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setActionInProgress((current) => ({ ...current, [documentId]: false }));
    }
  }

  async function updateDocument(documentId, fields) {
    try {
      await api(`documents/${documentId}`, { method: 'PATCH', body: JSON.stringify(fields) });
      toast.success('Document details updated.');
      await loadDocuments();
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function downloadDocument(documentId) {
    const popup = window.open('', '_blank');
    if (!popup) {
      toast.error('Allow pop-ups to download this private document.');
      return;
    }
    popup.opener = null;
    try {
      const result = await api(`documents/${documentId}/download`);
      popup.location.href = result.file_url;
    } catch (err) {
      popup.close();
      toast.error(err.message);
    }
  }

  async function downloadDocumentVersion(documentId, versionNumber) {
    const popup = window.open('', '_blank');
    if (!popup) {
      toast.error('Allow pop-ups to download this private document version.');
      return;
    }
    popup.opener = null;
    try {
      const result = await api(`documents/${documentId}/versions/${versionNumber}/download`);
      popup.location.href = result.file_url;
    } catch (err) {
      popup.close();
      toast.error(err.message);
    }
  }

  function tenancyLabel(tenancy) {
    const occupantNames = (tenancy.occupants || [])
      .map((occupant) => occupant.name || [occupant.first_name, occupant.last_name].filter(Boolean).join(' '))
      .filter(Boolean);
    const place = tenancy.property?.name || tenancy.property?.unit_name || tenancy.property?.address_line1
      || tenancy.building?.name || tenancy.building?.address_line1 || tenancy.property_label || tenancy.building_label;
    return [place, occupantNames.join(', ')].filter(Boolean).join(' — ') || `Tenancy ${tenancy.id.slice(0, 8)}`;
  }

  function shareableTenancies(document) {
    return tenancies.filter((tenancy) => {
      if (document.tenancy_id && tenancy.id !== document.tenancy_id) return false;
      if (document.property_id && tenancy.property_id !== document.property_id
        && !(document.building_id && (
          tenancy.building_id === document.building_id
          || tenancy.property?.building_id === document.building_id
        ))) return false;
      return true;
    });
  }

  function sharedStatus(document) {
    return (document.shares || []).some((share) => !share.revoked_at);
  }

  const availableProperties = profile?.role === 'tenant'
    ? [...new Map(tenancies.map((tenancy) => tenancy.property).filter(Boolean).map((property) => [property.id, property])).values()]
    : properties;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Document vault</CardTitle>
        <CardDescription>Uploads stay private until you deliberately share or submit them.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {tenancies.length > 1 && (
          <div>
            <Label>Showing documents for</Label>
            <Select value={filterTenancyId || 'all'} onValueChange={(value) => setFilterTenancyId(value === 'all' ? '' : value)}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All linked tenancies</SelectItem>
                {tenancies.map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancyLabel(tenancy)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        )}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Name</Label>
            <Input maxLength={160} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Gas safety record, Passport" />
          </div>
          <div>
            <Label>Category</Label>
            <Select value={form.document_type} onValueChange={(value) => setForm({ ...form, document_type: value })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {DOCUMENT_CATEGORIES.map((category) => (
                  <SelectItem key={category} value={category}>{category.replace(/_/g, ' ')}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Tenancy association</Label>
            <Select value={profile?.role === 'landlord' ? (form.tenancy_id || 'none') : form.tenancy_id} onValueChange={(value) => setForm({
              ...form,
              tenancy_id: value === 'none' ? '' : value,
              property_id: value === 'none' ? form.property_id : (tenancies.find((item) => item.id === value)?.property_id || form.property_id),
              room_id: '',
            })}>
              <SelectTrigger><SelectValue placeholder="Optional tenancy" /></SelectTrigger>
              <SelectContent>
                {profile?.role === 'landlord' && <SelectItem value="none">No tenancy association</SelectItem>}
                {tenancies.map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancyLabel(tenancy)}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label>Property</Label>
            <Select value={form.property_id} onValueChange={(value) => setForm({ ...form, property_id: value })}>
              <SelectTrigger><SelectValue placeholder="Optional property" /></SelectTrigger>
              <SelectContent>
                {availableProperties.map((p) => <SelectItem key={p.id} value={p.id}>{p.name || p.unit_name || p.address_line1}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
        </div>
        {form.property_id && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div>
              <Label>Assigned room (optional)</Label>
              <Select value={form.room_id || 'none'} onValueChange={(value) => setForm({ ...form, room_id: value === 'none' ? '' : value, communal_area_id: '' })}>
                <SelectTrigger><SelectValue placeholder="Whole property or room" /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">Whole property</SelectItem>
                  {rooms.map((room) => <SelectItem key={room.id} value={room.id}>{room.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {communalAreas.length > 0 && (
              <div>
                <Label>Communal area (optional)</Label>
                <Select value={form.communal_area_id || 'none'} onValueChange={(value) => setForm({ ...form, communal_area_id: value === 'none' ? '' : value, room_id: '' })}>
                  <SelectTrigger><SelectValue placeholder="No communal area" /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No communal area</SelectItem>
                    {communalAreas.map((area) => <SelectItem key={area.id} value={area.id}>{area.name}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        )}
        <div>
          <Label>File</Label>
          <Input type="file" accept="application/pdf,image/jpeg,image/png,image/webp,text/plain" onChange={(e) => {
            const selectedFile = e.target.files?.[0] || null;
            if (selectedFile?.size > MAX_DOCUMENT_SIZE_BYTES) {
              setFile(null);
              e.target.value = '';
              toast.error(MAX_DOCUMENT_SIZE_ERROR);
              return;
            }
            setFile(selectedFile);
          }} />
          <p className="mt-1 text-xs text-slate-500">Accepted formats: PDF, JPG/JPEG, PNG, WebP and TXT. Maximum file size: 20 MB per file.</p>
        </div>
        <div>
          <Label>Description or notes</Label>
          <Textarea rows={3} maxLength={5000} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional document description" />
        </div>
        <div>
          <Label>Text for AI extraction (optional)</Label>
          <Textarea rows={3} value={form.raw_text} onChange={(e) => setForm({ ...form, raw_text: e.target.value })} placeholder="Paste document text to extract metadata" />
          <Button onClick={extractMetadata} disabled={saving} className="mt-3 bg-brand-500 hover:bg-brand-600 text-white">Extract metadata</Button>
        </div>
        <div className="flex gap-3 flex-wrap">
          <Button onClick={uploadDocument} disabled={saving} className="bg-brand-500 hover:bg-brand-600 text-white">{saving ? 'Saving…' : 'Upload document'}</Button>
        </div>
        {metadata && (
          <div className="rounded-lg border bg-slate-50 p-4">
            <h3 className="font-semibold mb-2">AI metadata</h3>
            <pre className="text-xs overflow-x-auto whitespace-pre-wrap">{JSON.stringify(metadata, null, 2)}</pre>
          </div>
        )}
        {loading ? (
          <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading documents...</div>
        ) : documents.length === 0 ? (
          <div className="text-center py-8 text-slate-500">No documents uploaded yet.</div>
        ) : (
          <div className="space-y-3">
            {documents.map((doc) => (
              <Card key={doc.id} className="border-slate-200">
                <CardContent>
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <div className="font-semibold text-slate-900">{doc.name}</div>
                      <div className="text-xs text-slate-500">{(doc.document_type || 'other').replace(/_/g, ' ')}{doc.original_filename ? ` · ${doc.original_filename}` : ''}</div>
                    </div>
                    {doc.file_url && <Button size="sm" variant="link" onClick={() => downloadDocument(doc.id)}>Download</Button>}
                  </div>
                  {doc.description ? <div className="mt-2 text-sm text-slate-600">{doc.description}</div> : null}
                  <div className="mt-2 text-xs text-slate-500">
                    {doc.property_id ? `Property: ${availableProperties.find((property) => property.id === doc.property_id)?.name || availableProperties.find((property) => property.id === doc.property_id)?.address_line1 || 'Associated property'}` : null}
                    {doc.tenancy_id ? ` · Tenancy: ${tenancyLabel(tenancies.find((item) => item.id === doc.tenancy_id) || { id: doc.tenancy_id })}` : null}
                    {doc.room_id ? ` · Room: ${rooms.find((room) => room.id === doc.room_id)?.name || 'Assigned room'}` : null}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="outline">{doc.archived_at ? 'Archived' : sharedStatus(doc) ? 'Shared / submitted' : 'Private'}</Badge>
                    <Badge variant="outline">
                      {profile?.role === 'landlord' && doc.user_id === profile?.id
                        ? 'Review: not required'
                        : profile?.role === 'tenant' && doc.user_id === profile?.id
                          && doc.review_status === 'pending_review' && !sharedStatus(doc)
                          ? 'Review: not submitted'
                          : `Review: ${(doc.review_status || 'approved').replace(/_/g, ' ')}`}
                    </Badge>
                    <Badge variant="outline">Version {doc.version || 1}</Badge>
                    <span>Created {doc.created_at ? new Date(doc.created_at).toLocaleDateString() : '—'}</span>
                    {doc.updated_at && <span>Updated {new Date(doc.updated_at).toLocaleDateString()}</span>}
                  </div>
                  {doc.review_comment && <div className="mt-2 text-sm text-red-700">{doc.review_comment}</div>}
                  {profile?.role === 'landlord' && doc.user_id !== profile?.id && !doc.archived_at && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" onClick={() => reviewDocument(doc.id, 'approved')} className="bg-emerald-600 hover:bg-emerald-700 text-white">Approve</Button>
                      <Button size="sm" variant="outline" onClick={() => {
                        const comment = window.prompt('Reason for rejection');
                        if (comment) reviewDocument(doc.id, 'rejected', comment);
                      }}>Reject</Button>
                      <Button size="sm" variant="outline" onClick={() => {
                        const comment = window.prompt('Explain what replacement is required');
                        if (comment) reviewDocument(doc.id, 'replacement_requested', comment);
                      }}>Request replacement</Button>
                    </div>
                  )}
                  {profile?.role === 'tenant' && doc.user_id === profile?.id
                    && ['rejected', 'replacement_requested'].includes(doc.review_status) && (
                    <div className="mt-3">
                      <Label>Replacement file</Label>
                      <Input type="file" accept="application/pdf,image/jpeg,image/png,image/webp,text/plain" onChange={(event) => replaceDocument(doc.id, event.target.files?.[0])} />
                    </div>
                  )}
                  {!doc.archived_at && profile?.role === 'landlord' && doc.user_id === profile?.id && (
                    <div className="mt-4 rounded-lg border p-3">
                      <div className="text-sm font-medium">Share with selected occupants</div>
                      {(doc.shares || []).filter((share) => share.recipient_role === 'tenant').map((share) => {
                        const tenancy = tenancies.find((item) => item.id === share.tenancy_id);
                        const occupant = tenancy?.occupants?.find((item) => item.user_id === share.recipient_id);
                        return (
                          <div key={share.id} className="mt-2 flex items-center justify-between gap-2 text-xs">
                            <span>{occupant?.name || occupant?.email || 'Tenant'} · {share.revoked_at ? 'Revoked' : 'Shared'}</span>
                            {!share.revoked_at && <Button size="sm" variant="outline" disabled={actionInProgress[doc.id]} onClick={() => revokeShare(doc.id, share.id)}>Revoke</Button>}
                          </div>
                        );
                      })}
                      <div className="mt-3 grid grid-cols-1 gap-2">
                        <Select
                          value={shareDrafts[doc.id]?.tenancy_id || ''}
                          onValueChange={(value) => setShareDraft(doc.id, { tenancy_id: value, recipient_ids: [] })}
                        >
                          <SelectTrigger><SelectValue placeholder="Choose a linked tenancy" /></SelectTrigger>
                          <SelectContent>
                            {shareableTenancies(doc).map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancyLabel(tenancy)}</SelectItem>)}
                          </SelectContent>
                        </Select>
                        {(tenancies.find((item) => item.id === shareDrafts[doc.id]?.tenancy_id)?.occupants || [])
                          .filter((occupant) => occupant.user_id)
                          .map((occupant) => {
                            const selected = shareDrafts[doc.id]?.recipient_ids || [];
                            return (
                              <label key={occupant.id} className="flex items-center gap-2 text-sm">
                                <input
                                  type="checkbox"
                                  checked={selected.includes(occupant.user_id)}
                                  onChange={(event) => setShareDraft(doc.id, {
                                    recipient_ids: event.target.checked
                                      ? [...selected, occupant.user_id]
                                      : selected.filter((id) => id !== occupant.user_id),
                                  })}
                                />
                                {occupant.name || occupant.email}
                              </label>
                            );
                          })}
                        <Button
                          size="sm"
                          disabled={actionInProgress[doc.id] || !shareDrafts[doc.id]?.tenancy_id || !shareDrafts[doc.id]?.recipient_ids?.length}
                          onClick={() => shareDocument(doc.id, shareDrafts[doc.id].tenancy_id, shareDrafts[doc.id].recipient_ids)}
                        >
                          Share document
                        </Button>
                      </div>
                    </div>
                  )}
                  {!doc.archived_at && profile?.role === 'tenant' && doc.user_id === profile?.id && (
                    <div className="mt-3">
                      {(doc.shares || []).filter((share) => share.recipient_role === 'landlord').map((share) => (
                        <div key={share.id} className="mt-2 flex items-center justify-between gap-2 text-xs">
                          <span>{share.revoked_at ? 'Submission access revoked' : 'Submitted to linked landlord'} · {new Date(share.shared_at).toLocaleDateString()}</span>
                          {!share.revoked_at && <Button size="sm" variant="outline" disabled={actionInProgress[doc.id]} onClick={() => revokeShare(doc.id, share.id)}>Revoke submission</Button>}
                        </div>
                      ))}
                      {!(doc.shares || []).some((share) => share.recipient_role === 'landlord' && !share.revoked_at)
                        && tenancies.some((tenancy) => tenancy.id === (doc.tenancy_id || filterTenancyId)) && (
                        <Button
                          size="sm"
                          className="mt-2"
                          disabled={actionInProgress[doc.id]}
                          onClick={() => submitDocument(doc.id, doc.tenancy_id || filterTenancyId)}
                        >
                          Submit to linked landlord for review
                        </Button>
                      )}
                    </div>
                  )}
                  {!doc.archived_at && (doc.user_id === profile?.id || doc.owner_id === profile?.id) && (
                    <div className="mt-3 flex flex-wrap gap-2">
                      <Button size="sm" variant="outline" onClick={() => {
                        const name = window.prompt('Document name', doc.name);
                        if (name !== null && name.trim() && name.trim() !== doc.name) updateDocument(doc.id, { name: name.trim() });
                      }}>Rename</Button>
                      <Button size="sm" variant="outline" onClick={() => {
                        const description = window.prompt('Description or notes', doc.description || '');
                        if (description !== null && description !== (doc.description || '')) updateDocument(doc.id, { description });
                      }}>Edit description</Button>
                    </div>
                  )}
                  {(doc.review_history?.length > 0 || doc.versions?.length > 0 || doc.activity?.length > 0) && (
                    <details className="mt-3 text-xs text-slate-600">
                      <summary className="cursor-pointer font-medium">Document history</summary>
                      {doc.review_history?.map((entry) => (
                        <div key={entry.id} className="mt-2">
                          Version {entry.version_number}: {entry.review_status.replace(/_/g, ' ')}
                          {entry.reviewer_name ? ` by ${entry.reviewer_name}` : ''}
                          {' · '}{new Date(entry.reviewed_at).toLocaleString()}{entry.review_comment ? ` — ${entry.review_comment}` : ''}
                        </div>
                      ))}
                      {doc.versions?.map((version) => (
                        <div key={version.id} className="mt-2 flex items-center justify-between gap-2">
                          <span>Previous version {version.version_number}: {version.original_filename || 'File'} · {new Date(version.replaced_at).toLocaleString()}</span>
                          <Button size="sm" variant="link" onClick={() => downloadDocumentVersion(doc.id, version.version_number)}>Download version</Button>
                        </div>
                      ))}
                      {doc.activity?.map((event) => (
                        <div key={event.id} className="mt-2">{event.event_type.replace(/_/g, ' ')} · {new Date(event.created_at).toLocaleString()}</div>
                      ))}
                    </details>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function MaintenanceTab({ api, profile, properties, tenancyId, tenancy }) {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ property_id: '', tenancy_id: '', title: '', description: '', photos: [] });
  const [updateMessage, setUpdateMessage] = useState({});

  const loadRequests = useCallback(async () => {
    setLoading(true);
    try {
      if (profile?.role === 'tenant' && !tenancyId) {
        setRequests([]);
        return;
      }
      const path = profile?.role === 'tenant'
        ? `maintenance?tenancy_id=${encodeURIComponent(tenancyId)}`
        : 'maintenance';
      const result = await api(path);
      setRequests(result.maintenance_requests || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role, tenancyId]);

  useEffect(() => { loadRequests(); }, [loadRequests]);
  useEffect(() => {
    if (profile?.role !== 'tenant') return;
    const relatedProperty = tenancy?.property_id
      ? properties.find((property) => property.id === tenancy.property_id)
      : properties.find((property) => property.building_id === tenancy?.building_id);
    setForm((current) => ({
      ...current,
      property_id: relatedProperty?.id || '',
      tenancy_id: tenancy?.id || '',
    }));
  }, [profile?.role, properties, tenancy?.id, tenancy?.property_id, tenancy?.building_id]);

  async function createRequest() {
    if (!form.property_id || !form.title) {
      toast.error('Property and title are required.');
      return;
    }
    setSaving(true);
    try {
      const photo_urls = [];
      for (const file of form.photos) {
        const uploaded = await uploadToBucket('maintenance', file);
        photo_urls.push(uploaded.path);
      }
      await api('maintenance', {
        method: 'POST',
        body: JSON.stringify({
          property_id: form.property_id,
          tenancy_id: form.tenancy_id || null,
          title: form.title,
          description: form.description || null,
          photo_urls,
        }),
      });
      toast.success('Maintenance request created');
      setForm(profile?.role === 'tenant'
        ? { property_id: form.property_id, tenancy_id: tenancy?.id || '', title: '', description: '', photos: [] }
        : { property_id: '', tenancy_id: '', title: '', description: '', photos: [] });
      loadRequests();
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function resolveRequest(id) {
    try {
      await api(`maintenance/${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'resolved' }) });
      toast.success('Request resolved');
      loadRequests();
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function addUpdate(id) {
    const message = String(updateMessage[id] || '').trim();
    if (!message) {
      toast.error('Update message required');
      return;
    }
    try {
      await api(`maintenance/${id}/updates`, {
        method: 'POST',
        body: JSON.stringify({ message }),
      });
      toast.success('Maintenance update sent');
      setUpdateMessage((current) => ({ ...current, [id]: '' }));
      loadRequests();
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Maintenance requests</CardTitle>
        <CardDescription>Track repairs, attach photos, and resolve issues with your landlord or tenant.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Property</Label>
            <Select value={form.property_id} onValueChange={(value) => setForm({ ...form, property_id: value })}>
              <SelectTrigger><SelectValue placeholder="Select a property" /></SelectTrigger>
              <SelectContent>
                {properties.map((p) => <SelectItem key={p.id} value={p.id}>{p.address_line1}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label>Tenancy ID</Label>
            <Input value={form.tenancy_id} onChange={(e) => setForm({ ...form, tenancy_id: e.target.value })} placeholder="Optional tenancy ID" />
          </div>
        </div>
        <div>
          <Label>Issue title</Label>
          <Input value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="Leaking sink, broken window, etc." />
        </div>
        <div>
          <Label>Description</Label>
          <Textarea rows={4} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Describe the problem and urgency." />
        </div>
        <div>
          <Label>Photos</Label>
          <Input type="file" accept="image/*" multiple onChange={(e) => setForm({ ...form, photos: Array.from(e.target.files || []) })} />
          {form.photos.length > 0 && <p className="text-xs text-slate-500 mt-1">{form.photos.length} photo(s) selected</p>}
        </div>
        <Button onClick={createRequest} disabled={saving} className="bg-brand-500 hover:bg-brand-600 text-white">{saving ? 'Saving…' : 'Submit request'}</Button>

        {loading ? (
          <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading requests...</div>
        ) : requests.length === 0 ? (
          <div className="text-center py-8 text-slate-500">No maintenance requests yet.</div>
        ) : (
          <div className="space-y-3">
            {requests.map((request) => (
              <Card key={request.id} className="border-slate-200">
                <CardContent>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="font-semibold text-slate-900">{request.title}</div>
                      <div className="text-xs text-slate-500">{request.status}</div>
                    </div>
                    {profile?.role === 'landlord' && request.status !== 'resolved' ? (
                      <Button size="sm" onClick={() => resolveRequest(request.id)} className="bg-emerald-600 hover:bg-emerald-700 text-white">Resolve</Button>
                    ) : null}
                  </div>
                  {request.description ? <div className="mt-2 text-sm text-slate-600">{request.description}</div> : null}
                  {Array.isArray(request.updates) && request.updates.length > 0 && (
                    <div className="mt-3 space-y-2">
                      {request.updates.map((update) => (
                        <div key={update.id} className="rounded border bg-slate-50 px-3 py-2 text-xs text-slate-700">
                          {update.message}
                          {update.status && <span className="ml-2 text-slate-500">· {update.status}</span>}
                        </div>
                      ))}
                    </div>
                  )}
                  {profile?.role === 'landlord' && request.status !== 'resolved' && (
                    <div className="mt-3 grid gap-2 sm:grid-cols-[1fr_auto]">
                      <Input
                        value={updateMessage[request.id] || ''}
                        onChange={(event) => setUpdateMessage((current) => ({ ...current, [request.id]: event.target.value }))}
                        placeholder="Add an update for the tenant"
                      />
                      <Button size="sm" variant="outline" onClick={() => addUpdate(request.id)}>Send update</Button>
                    </div>
                  )}
                  {Array.isArray(request.photo_urls) && request.photo_urls.length > 0 && (
                    <div className="mt-3 grid grid-cols-2 gap-2">
                      {request.photo_urls.map((url, index) => <img key={index} src={url} onClick={() => window.open(url, '_blank', 'noopener,noreferrer')} className="h-24 w-full cursor-zoom-in rounded bg-slate-100 object-contain" alt="Maintenance" />)}
                    </div>
                  )}
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ReceiptsTab({ api, profile, tenancyId }) {
  const [receipts, setReceipts] = useState([]);
  const [loading, setLoading] = useState(true);

  const loadReceipts = useCallback(async () => {
    setLoading(true);
    try {
      if (profile?.role === 'tenant' && !tenancyId) {
        setReceipts([]);
        return;
      }
      const path = profile?.role === 'tenant'
        ? `receipts?tenancy_id=${encodeURIComponent(tenancyId)}`
        : 'receipts';
      const result = await api(path);
      setReceipts(result.receipts || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role, tenancyId]);

  useEffect(() => { loadReceipts(); }, [loadReceipts]);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Receipts</CardTitle>
        <CardDescription>Download official payment receipts and keep tenancy accounts up to date.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading receipts...</div>
        ) : receipts.length === 0 ? (
          <div className="text-center py-8 text-slate-500">No receipts have been generated yet.</div>
        ) : (
          <div className="space-y-3">
            {receipts.map((receipt) => (
              <Card key={receipt.id} className="border-slate-200">
                <CardContent>
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <div className="font-semibold text-slate-900">Receipt {receipt.id.slice(0, 8)}</div>
                      <div className="text-xs text-slate-500">Amount: £{receipt.amount} · Date: {receipt.date}</div>
                    </div>
                    {receipt.pdf_url ? (
                      <a href={receipt.pdf_url} target="_blank" rel="noreferrer" className="text-brand-600 hover:underline">Download PDF</a>
                    ) : (
                      <span className="text-xs text-slate-400">PDF pending</span>
                    )}
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ProfileTab({ api, profile }) {
  const [form, setForm] = useState({
    name: profile?.name || '',
    email: profile?.email || '',
    phone: profile?.phone || '',
    country: profile?.country || 'UK',
    job_title: profile?.job_title || '',
    income_range: profile?.income_range || '',
  });
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setForm({
      name: profile?.name || '',
      email: profile?.email || '',
      phone: profile?.phone || '',
      country: profile?.country || 'UK',
      job_title: profile?.job_title || '',
      income_range: profile?.income_range || '',
    });
  }, [profile]);

  async function saveProfile() {
    setSaving(true);
    try {
      const { profile: updated } = await api('me', {
        method: 'PATCH',
        body: JSON.stringify({
          name: form.name,
          phone: form.phone,
          country: form.country,
          job_title: form.job_title,
          income_range: form.income_range,
        }),
      });
      setForm({ ...form, ...updated });
      toast.success('Profile updated');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Personal profile</CardTitle>
        <CardDescription>Keep your tenant or landlord profile up to date and save application details.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Name</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </div>
          <div>
            <Label>Email</Label>
            <Input value={form.email} disabled />
          </div>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Phone</Label>
            <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
          </div>
          <div>
            <Label>Country</Label>
            <Input value={form.country} onChange={(e) => setForm({ ...form, country: e.target.value })} />
          </div>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Job title</Label>
            <Input value={form.job_title} onChange={(e) => setForm({ ...form, job_title: e.target.value })} placeholder="e.g. Software engineer" />
          </div>
          <div>
            <Label>Income range</Label>
            <Input value={form.income_range} onChange={(e) => setForm({ ...form, income_range: e.target.value })} placeholder="e.g. £40k-£50k" />
          </div>
        </div>
        <Button onClick={saveProfile} disabled={saving} className="bg-brand-500 hover:bg-brand-600 text-white">{saving ? 'Saving…' : 'Save profile'}</Button>
      </CardContent>
    </Card>
  );
}

function App() {
  const [view, setView] = useState('loading');
  const [authMode, setAuthMode] = useState('signup');
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const { loc, update: updateLoc } = useLocaleState();

  const loadProfile = useCallback(async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const invitationToken = new URLSearchParams(window.location.search).get('inviteToken');
      if (invitationToken && session?.access_token) {
        try {
          await acceptInvitationForSession(invitationToken, session.access_token);
        } catch (error) {
          toast.error(error.message || 'Could not accept invitation');
        }
      }
      const { user: u, profile: p } = await api('me');
      setUser(u); setProfile(p);
      setView('dashboard');
    } catch (e) {
      console.error('me error', e);
      setView('landing');
    }
  }, []);

  useEffect(() => {
    supabase.auth.getSession().then(({ data: { session } }) => {
      if (session) loadProfile();
      else {
        const inviteParams = new URLSearchParams(window.location.search);
        const inviteEmail = inviteParams.get('inviteEmail');
        if (inviteEmail) {
          setAuthMode('signup');
          setView('auth');
        } else {
          setView('landing');
        }
      }
    });
    const { data: sub } = supabase.auth.onAuthStateChange((_e, session) => {
      if (session) loadProfile();
      else { setUser(null); setProfile(null); setView('landing'); }
    });
    return () => sub.subscription.unsubscribe();
  }, [loadProfile]);

  async function signOut() { await supabase.auth.signOut(); }

  if (view === 'loading') return <div className="min-h-screen flex items-center justify-center"><Loader2 className="h-6 w-6 animate-spin text-brand-600"/></div>;
  if (view === 'landing') return <Landing loc={loc} updateLoc={updateLoc} onGetStarted={()=>{setAuthMode('signup'); setView('auth');}} onSignIn={()=>{setAuthMode('login'); setView('auth');}}/>;
  if (view === 'auth') return <AuthPage loc={loc} mode={authMode} setMode={setAuthMode} onSuccess={loadProfile} onBack={()=>setView('landing')}/>;
  if (view === 'dashboard' && user) return <Dashboard loc={loc} updateLoc={updateLoc} user={user} profile={profile} onSignOut={signOut}/>;
  return null;
}

export default App;
