'use client';

import Link from 'next/link';
import { useEffect, useState, useCallback } from 'react';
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
import { Sheet, SheetContent, SheetTrigger } from '@/components/ui/sheet';
import { Building2, Sparkles, FileText, Camera, Wrench, ShieldCheck, LogOut, Plus, Loader2, ArrowRight, CheckCircle2, AlertTriangle, ScanSearch, Home, ChevronLeft, Upload, Send, Trash2, Calendar, Mail, TrendingUp, Bot, MessageSquare, Menu, X, Copy, Bell } from 'lucide-react';
import { t, detectLocale, saveLocale, formatCurrency } from '@/lib/i18n';
import { useLocaleState, ThemeToggle, SettingsDialog, AIRentEstimator, AICoPilot, AIDisputeBuilder, PrintInventoryButton } from '@/lib/features';
import { getPromotionConfig } from '@/lib/promotion';
import { getPropertyEntitlement } from '@/lib/propertyEntitlements';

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
  const [files, setFiles] = useState([]);
  const [previews, setPreviews] = useState([]);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState(null);
  const [inventoryId, setInventoryId] = useState('');
  const [savedInventories, setSavedInventories] = useState([]);
  const [saving, setSaving] = useState(false);
  const [complianceFile, setComplianceFile] = useState(null);
  const [tenancies, setTenancies] = useState([]);
  const [shareTenancyId, setShareTenancyId] = useState('');
  const [sharing, setSharing] = useState(false);
  const [reviewDetails, setReviewDetails] = useState({ shares: [], comments: [] });

  useEffect(() => {
    let active = true;
    if (!propertyId) {
      setSavedInventories([]);
      return () => { active = false; };
    }
    api(`properties/${propertyId}`)
      .then((response) => { if (active) setSavedInventories(response.inventories || []); })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load saved inventories'); });
    return () => { active = false; };
  }, [propertyId]);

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
          || (property?.building_id && tenancy.building_id === property.building_id)
        ));
        if (active) setTenancies(matches);
      })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load tenancies for sharing'); });
    return () => { active = false; };
  }, [api, properties, propertyId]);

  useEffect(() => {
    let active = true;
    if (!inventoryId) {
      setReviewDetails({ shares: [], comments: [] });
      return () => { active = false; };
    }
    api(`inventories/${inventoryId}`)
      .then((response) => {
        if (active) setReviewDetails({ shares: response.shares || [], comments: response.comments || [] });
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
    setLoading(true); setResult(null); setInventoryId('');
    try {
      toast.info('Uploading photos...');
      const photoPaths = [];
      for (const f of files) photoPaths.push(await uploadPrivateEvidence(f));
      toast.info('AI is analyzing photos...');
      const { inventory } = await api('inventories/generate', {
        method: 'POST',
        body: JSON.stringify({ property_id: propertyId, photo_paths: photoPaths }),
      });
      setResult(inventory.ai_inventory_json);
      setInventoryId(inventory.id);
      setSavedInventories((current) => [inventory, ...current.filter((saved) => saved.id !== inventory.id)]);
      toast.success('Inventory generated!');
    } catch (e) { toast.error(e.message); } finally { setLoading(false); }
  }

  async function saveReview() {
    if (!inventoryId || !result) return;
    setSaving(true);
    try {
      const { inventory } = await api(`inventories/${inventoryId}`, {
        method: 'PATCH',
        body: JSON.stringify({ ai_inventory_json: result, base_version: result.version || 1 }),
      });
      setResult(inventory.ai_inventory_json);
      setSavedInventories((current) => current.map((saved) => saved.id === inventory.id ? inventory : saved));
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
      setReviewDetails({ shares: response.shares || [], comments: response.comments || [] });
      toast.success('Inventory shared with the tenancy');
    } catch (error) { toast.error(error.message || 'Unable to share inventory'); }
    finally { setSharing(false); }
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
            setInventoryId('');
            setResult(null);
          }}>
            <SelectTrigger><SelectValue placeholder={t('selectProperty', lang)}/></SelectTrigger>
            <SelectContent>
              {properties.map(p => <SelectItem key={p.id} value={p.id}>{p.address_line1}{p.postcode ? `, ${p.postcode}` : ''}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {savedInventories.length > 0 && (
          <div>
            <Label>Saved inventories</Label>
            <Select value={inventoryId} onValueChange={(id) => {
              const saved = savedInventories.find((inventory) => inventory.id === id);
              if (saved) { setInventoryId(saved.id); setResult(saved.ai_inventory_json); }
            }}>
              <SelectTrigger><SelectValue placeholder="Choose a saved inventory"/></SelectTrigger>
              <SelectContent>
                {savedInventories.map((inventory) => (
                  <SelectItem key={inventory.id} value={inventory.id}>
                    {new Date(inventory.created_at).toLocaleDateString()} · {inventory.ai_inventory_json?.review_status || 'draft'}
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
        {result && <>
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
            AI-generated observations are a draft, not verified evidence or a legal assessment. Review and correct each item before sharing or relying on it.
          </div>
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
                      .filter((tenancy) => tenancy.status === 'active' && !reviewDetails.shares.some((share) => share.tenancy_id === tenancy.id))
                      .map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_label || tenancy.building_label || 'Tenancy'} · {(tenancy.occupants || []).map((occupant) => occupant.email).filter(Boolean).join(', ') || 'Tenant'}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Button type="button" onClick={shareInventory} disabled={sharing || !shareTenancyId || result.review_status !== 'reviewed'}>
                  {sharing ? 'Sharing...' : 'Share reviewed inventory'}
                </Button>
              </div>
              {reviewDetails.shares.map((share) => (
                <div key={share.id} className="rounded border p-2 text-sm">
                  <div>Shared {new Date(share.shared_at).toLocaleString()}</div>
                  <div>Receipt acknowledged: {share.receipt_acknowledged_at ? new Date(share.receipt_acknowledged_at).toLocaleString() : 'No'}</div>
                  <div>Tenant position: {share.tenant_position || 'not recorded'}{share.tenant_position_at ? ` · ${new Date(share.tenant_position_at).toLocaleString()}` : ''}</div>
                </div>
              ))}
              {reviewDetails.comments.length === 0 ? <p className="text-sm text-slate-500">No tenant comments yet.</p> : (
                <div className="space-y-2">
                  {reviewDetails.comments.map((comment) => (
                    <div key={comment.id} className="rounded border p-2 text-sm">
                      <div className="flex flex-wrap justify-between gap-2"><Badge variant="outline">{comment.comment_type.replace('_', ' ')}</Badge><time className="text-xs text-slate-500">{new Date(comment.created_at).toLocaleString()}</time></div>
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

function TenantInventoriesTab({ api }) {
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
      const response = await api('tenant/inventories');
      const rows = response.inventories || [];
      setInventories(rows);
      setSelectedShareId((current) => rows.some((row) => row.share.id === current) ? current : rows[0]?.share.id || '');
    } catch (error) {
      toast.error(error.message || 'Unable to load shared inventories');
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role, properties]);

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
                        {new Date(inventory.created_at).toLocaleDateString()} · {inventory.ai_inventory_json?.review_status || 'inventory'}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {selected && (
                  <>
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
                          <div className="flex flex-wrap justify-between gap-2"><Badge variant="outline">{item.comment_type.replace('_', ' ')}</Badge><time className="text-xs text-slate-500">{new Date(item.created_at).toLocaleString()}</time></div>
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
            <thead><tr className="text-left text-slate-500 text-xs"><th className="py-1">Item</th><th>Qty</th><th>Condition</th><th>Notes</th></tr></thead>
            <tbody>{(room.items||[]).map((it,j) => (
              <tr key={j} className="border-t">
                <td className="py-1.5">{editable ? <Input aria-label={`Item ${j + 1}`} value={it.item || ''} onChange={(event) => updateItem(i, j, 'item', event.target.value)}/> : it.item}</td>
                <td>{editable ? <Input aria-label={`Item ${j + 1} quantity`} type="number" min="0" value={it.quantity ?? ''} onChange={(event) => updateItem(i, j, 'quantity', event.target.value === '' ? '' : Number(event.target.value))}/> : it.quantity}</td>
                <td>{editable ? <Select value={it.condition || 'unknown'} onValueChange={(value) => updateItem(i, j, 'condition', value)}><SelectTrigger className="w-32"><SelectValue/></SelectTrigger><SelectContent>{['excellent', 'good', 'fair', 'poor', 'damaged', 'unknown'].map((value) => <SelectItem key={value} value={value}>{value}</SelectItem>)}</SelectContent></Select> : <ConditionBadge c={it.condition}/>}</td>
                <td className="text-slate-600 text-xs">{editable ? <Input aria-label={`Item ${j + 1} notes`} value={it.notes || ''} onChange={(event) => updateItem(i, j, 'notes', event.target.value)}/> : it.notes}</td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

function ConditionBadge({ c }) {
  const map = { excellent: 'bg-green-100 text-green-700', good: 'bg-blue-100 text-brand-700', fair: 'bg-yellow-100 text-yellow-700', poor: 'bg-orange-100 text-orange-700', damaged: 'bg-red-100 text-red-700' };
  return <span className={`text-xs px-2 py-0.5 rounded ${map[c] || 'bg-slate-100 text-slate-700'}`}>{c}</span>;
}

function AgreementWorkflow({ api, profile, properties }) {
  const [tenancies, setTenancies] = useState([]);
  const [contracts, setContracts] = useState([]);
  const [tenancyId, setTenancyId] = useState('');
  const [selectedContractId, setSelectedContractId] = useState('');
  const [draftText, setDraftText] = useState('');
  const [signatureName, setSignatureName] = useState('');
  const [signatureConsent, setSignatureConsent] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [contractResult, tenancyResult] = await Promise.all([
        api('contracts'),
        profile?.role === 'landlord' ? api('tenancies') : api('tenant/tenancies'),
      ]);
      setContracts(contractResult.contracts || []);
      setTenancies(tenancyResult.tenancies || []);
    } catch (error) {
      toast.error(error.message || 'Unable to load tenancy agreements');
    } finally {
      setLoading(false);
    }
  }, [api, profile?.role]);

  useEffect(() => { load(); }, [load]);

  const selectedContract = contracts.find((contract) => contract.id === selectedContractId) || null;

  useEffect(() => {
    if (selectedContract) setDraftText(selectedContract.draft_text || selectedContract.raw_text || '');
  }, [selectedContract]);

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
      toast.success('Agreement draft generated');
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
        ? { draft_text: draftText, status: 'landlord_review', change_reason: 'Landlord reviewed agreement' }
        : action === 'issue'
          ? { action: 'issue' }
          : action === 'cancel'
            ? { action: 'cancel' }
            : action === 'supersede'
              ? { action: 'supersede' }
          : action === 'tenant_sign'
            ? { action: 'tenant_sign', signature_name: signatureName, signature_consent: signatureConsent }
            : { action: 'landlord_countersign', signature_name: signatureName, signature_consent: signatureConsent };
      await api(`contracts/${selectedContract.id}`, { method: 'PATCH', body: JSON.stringify(body) });
      toast.success(action === 'draft' ? 'Draft updated' : action === 'issue' ? 'Agreement issued' : action === 'tenant_sign' ? 'Agreement signed' : 'Agreement countersigned');
      setSignatureConsent(false);
      setSignatureName('');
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
    printWindow.document.write(`<html><head><title>Tenancy Agreement</title></head><body><pre style="white-space:pre-wrap;font-family:Arial, sans-serif">${(draftText || '').replace(/[&<>]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[character]))}</pre></body></html>`);
    printWindow.document.close();
    printWindow.focus();
    printWindow.print();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tenancy agreement workflow</CardTitle>
        <CardDescription>Draft, review, issue, sign and countersign a version-preserved agreement.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {profile?.role === 'landlord' && (
          <div className="grid gap-3 md:grid-cols-[1fr_auto]">
            <div><Label>Tenancy</Label><Select value={tenancyId} onValueChange={setTenancyId}><SelectTrigger><SelectValue placeholder="Select a tenancy"/></SelectTrigger><SelectContent>{tenancies.map((tenancy) => <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_label || tenancy.building_label || tenancy.property?.address_line1 || tenancy.building?.name || tenancy.id}</SelectItem>)}</SelectContent></Select></div>
            <div className="flex items-end"><Button onClick={generate} disabled={saving || !tenancyId} className="bg-brand-500 hover:bg-brand-600 text-white">Generate draft</Button></div>
          </div>
        )}
        {loading ? <div className="py-8 text-center text-slate-500"><Loader2 className="mr-2 inline h-4 w-4 animate-spin"/>Loading agreements...</div>
          : contracts.length === 0 ? <p className="text-sm text-slate-500">No agreements yet.</p>
          : (
            <div className="grid gap-4 lg:grid-cols-[260px_1fr]">
              <div className="space-y-2">{contracts.map((contract) => (
                <button key={contract.id} type="button" onClick={() => setSelectedContractId(contract.id)} className={`w-full rounded-lg border p-3 text-left ${selectedContractId === contract.id ? 'border-brand-500 bg-brand-50' : ''}`}>
                  <div className="text-sm font-semibold">Agreement v{contract.version || 1}</div>
                  <div className="mt-1 text-xs text-slate-500">{contract.status}</div>
                </button>
              ))}</div>
              {selectedContract ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge variant="outline">{selectedContract.status}</Badge>
                    <Button size="sm" variant="outline" onClick={printAgreement}>Print / download text</Button>
                    {selectedContract.signed_file_url && (
                      <a href={selectedContract.signed_file_url} target="_blank" rel="noreferrer">
                        <Button size="sm" variant="outline" type="button">Download signed PDF</Button>
                      </a>
                    )}
                  </div>
                  {profile?.role === 'landlord' && ['draft', 'landlord_review', 'issued'].includes(selectedContract.status) ? (
                    <div><Label>Agreement text</Label><Textarea rows={16} value={draftText} onChange={(event) => setDraftText(event.target.value)} /></div>
                  ) : <pre className="max-h-[420px] overflow-auto whitespace-pre-wrap rounded border bg-slate-50 p-4 text-sm">{draftText}</pre>}
                  {profile?.role === 'landlord' && ['draft', 'landlord_review'].includes(selectedContract.status) && (
                    <div className="flex gap-2"><Button size="sm" variant="outline" onClick={() => updateContract('draft')} disabled={saving}>Save review</Button><Button size="sm" onClick={() => updateContract('issue')} disabled={saving}>Issue to tenant</Button></div>
                  )}
                  {profile?.role === 'landlord' && !['cancelled', 'superseded', 'countersigned'].includes(selectedContract.status) && (
                    <div className="flex flex-wrap gap-2">
                      <Button size="sm" variant="destructive" onClick={() => updateContract('cancel')} disabled={saving}>Cancel agreement</Button>
                      {['issued', 'tenant_signed'].includes(selectedContract.status) && (
                        <Button size="sm" variant="outline" onClick={() => updateContract('supersede')} disabled={saving}>Supersede agreement</Button>
                      )}
                    </div>
                  )}
                  {profile?.role === 'tenant' && selectedContract.status === 'issued' && (
                    <div className="space-y-3 rounded border p-3">
                      <p className="text-xs text-slate-600">By typing your name and continuing, you consent to an electronic record of this tenancy agreement. This is not a third-party e-sign provider certificate.</p>
                      <div><Label>Typed signature name</Label><Input value={signatureName} onChange={(event) => setSignatureName(event.target.value)} /></div>
                      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={signatureConsent} onChange={(event) => setSignatureConsent(event.target.checked)} /><span>I have reviewed the agreement and consent to signing electronically.</span></label>
                      <Button onClick={() => updateContract('tenant_sign')} disabled={saving || !signatureName || !signatureConsent}>Sign agreement</Button>
                    </div>
                  )}
                  {profile?.role === 'landlord' && selectedContract.status === 'tenant_signed' && (
                    <div className="space-y-3 rounded border p-3">
                      <div><Label>Landlord countersignature name</Label><Input value={signatureName} onChange={(event) => setSignatureName(event.target.value)} /></div>
                      <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={signatureConsent} onChange={(event) => setSignatureConsent(event.target.checked)} /><span>I confirm this is the landlord countersignature.</span></label>
                      <Button onClick={() => updateContract('landlord_countersign')} disabled={saving || !signatureName || !signatureConsent}>Countersign agreement</Button>
                    </div>
                  )}
                  {selectedContract.status === 'countersigned' && <Badge className="bg-emerald-100 text-emerald-700">Fully countersigned</Badge>}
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

function TenancyDialog({ propertyId, buildingId, onCreated }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ start_date: '', end_date: '', rent_amount: '', rent_frequency: 'monthly', deposit_amount: '' });
  const [tenants, setTenants] = useState([{ first_name: '', last_name: '', email: '', is_lead: true }]);
  const [scope, setScope] = useState(buildingId ? 'flat_unit' : 'standalone');
  const [rooms, setRooms] = useState([]);
  const [roomIds, setRoomIds] = useState([]);
  const [loading, setLoading] = useState(false);
  const [invitationResults, setInvitationResults] = useState([]);

  useEffect(() => {
    if (!open) return;
    (async () => {
      try {
        const result = await api(`rooms?property_id=${encodeURIComponent(propertyId)}`);
        setRooms(result.rooms || []);
      } catch (error) {
        toast.error(error.message || 'Unable to load rooms');
      }
    })();
  }, [open, propertyId]);

  function updateTenant(index, field, value) {
    setTenants((current) => current.map((tenant, tenantIndex) => tenantIndex === index ? { ...tenant, [field]: value } : tenant));
  }

  function setLeadTenant(index) {
    setTenants((current) => current.map((tenant, tenantIndex) => ({ ...tenant, is_lead: tenantIndex === index })));
  }

  async function submit() {
    setLoading(true);
    try {
      const result = await api('tenancies', { method: 'POST', body: JSON.stringify({ ...form, tenants, scope, room_ids: scope === 'room' ? roomIds : [], property_id: scope === 'building' ? null : propertyId, building_id: scope === 'building' || scope === 'flat_unit' ? buildingId : null, rent_amount: parseFloat(form.rent_amount)||null, deposit_amount: parseFloat(form.deposit_amount)||null }) });
      toast.success('Tenancy and invitations created');
      setInvitationResults(result.invitations || []);
      if (result.warning) {
        toast.error(result.warning);
      }
      onCreated();
    } catch (e) {
      toast.error(e.message);
    } finally {
      setLoading(false);
    }
  }
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button variant="outline" size="sm"><Plus className="h-3 w-3 mr-1"/>Invite tenant</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader><DialogTitle>New tenancy</DialogTitle></DialogHeader>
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
                {!buildingId && <SelectItem value="standalone">Standalone property</SelectItem>}
                {buildingId && <SelectItem value="flat_unit">Individual flat/unit</SelectItem>}
                {buildingId && <SelectItem value="building">Whole building</SelectItem>}
                <SelectItem value="room">Individual room</SelectItem>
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
        <DialogFooter><Button onClick={submit} disabled={loading} className="bg-brand-500 hover:bg-brand-600">{loading?<Loader2 className="h-4 w-4 animate-spin"/>:'Create'}</Button></DialogFooter>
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
  const [communalForm, setCommunalForm] = useState({ building_id: '', name: '', area_type: '', description: '' });
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [buildingResult, roomResult] = await Promise.all([
        api('buildings'),
        api('rooms'),
      ]);
      setBuildings(buildingResult.buildings || []);
      setRooms(roomResult.rooms || []);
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
    if (!communalForm.building_id || !communalForm.name) {
      toast.error('Building and communal area name are required');
      return;
    }
    try {
      await api('communal-areas', {
        method: 'POST',
        body: JSON.stringify(communalForm),
      });
      toast.success('Communal area created');
      setCommunalForm({ building_id: '', name: '', area_type: '', description: '' });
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
            {buildings.map((building) => (
              <div key={building.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3 text-sm">
                <div><strong>{building.name || building.address_line1}</strong>{building.address_line1 ? ` · ${building.address_line1}` : ''}</div>
                <div className="flex gap-2">
                  <Button size="sm" variant="outline" onClick={() => editBuilding(building)}>Edit</Button>
                  <Button size="sm" variant="destructive" onClick={() => archiveBuilding(building)}>Archive</Button>
                </div>
              </div>
            ))}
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
          <div><Label>Building</Label><Select value={communalForm.building_id} onValueChange={(value) => setCommunalForm({ ...communalForm, building_id: value })}><SelectTrigger><SelectValue placeholder="Select building"/></SelectTrigger><SelectContent>{buildings.map((building) => <SelectItem key={building.id} value={building.id}>{building.name || building.address_line1}</SelectItem>)}</SelectContent></Select></div>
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
            <div><Label>Property/unit</Label><Select value={roomForm.property_id} onValueChange={(value) => setRoomForm({ ...roomForm, property_id: value })}><SelectTrigger><SelectValue placeholder="Select"/></SelectTrigger><SelectContent>{properties.map((property) => <SelectItem key={property.id} value={property.id}>{property.name || property.address_line1}</SelectItem>)}</SelectContent></Select></div>
            <div><Label>Room name</Label><Input value={roomForm.name} onChange={(event) => setRoomForm({ ...roomForm, name: event.target.value })}/></div>
            <div><Label>Room type</Label><Input value={roomForm.room_type} onChange={(event) => setRoomForm({ ...roomForm, room_type: event.target.value })} placeholder="Double, ensuite"/></div>
            <div><Label>Rent (£)</Label><Input type="number" min="0" value={roomForm.rent_amount} onChange={(event) => setRoomForm({ ...roomForm, rent_amount: event.target.value })}/></div>
          </div>
          <Button onClick={createRoom} className="bg-brand-500 hover:bg-brand-600 text-white">Create room</Button>
          {loading ? <div className="text-sm text-slate-500">Loading rooms...</div> : rooms.length === 0 ? <p className="text-sm text-slate-500">No rooms configured.</p> : (
            <div className="space-y-2">{rooms.map((room) => (
              <div key={room.id} className="flex items-center justify-between rounded border p-3 text-sm">
                <div><strong>{room.name}</strong>{room.room_type ? ` · ${room.room_type}` : ''} · {room.status}</div>
                <Button size="sm" variant="outline" onClick={() => archiveRoom(room.id)}><Trash2 className="mr-1 h-3 w-3"/>Archive</Button>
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

function NotificationsTab({ api }) {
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
    return () => {
      if (channel) supabase.removeChannel(channel);
    };
  }, [load]);
  async function markRead(notificationId, read) {
    await api(`notifications/${notificationId}`, { method: 'PATCH', body: JSON.stringify({ read }) });
    load();
  }
  return <Card><CardHeader><CardTitle className="flex items-center gap-2"><Bell className="h-5 w-5"/>Notifications</CardTitle></CardHeader><CardContent>
    {loading ? <Loader2 className="h-5 w-5 animate-spin"/> : notifications.length === 0 ? <p className="text-sm text-slate-500">No notifications.</p> : <div className="space-y-2">{notifications.map((item) => <div key={item.id} className={`rounded-lg border p-3 text-sm ${item.read_at ? 'opacity-70' : 'border-brand-300'}`}><div className="font-medium">{item.message}</div><div className="mt-1 flex items-center justify-between text-xs text-slate-500"><span>{item.type}</span><Button size="sm" variant="ghost" onClick={() => markRead(item.id, !item.read_at)}>{item.read_at ? 'Mark unread' : 'Mark read'}</Button></div></div>)}</div>}
  </CardContent></Card>;
}

function PropertyCard({ property, onChanged, loc, profile }) {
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

function TenantPersonalDashboard({ api }) {
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try { const result = await api('tenant/dashboard'); setSummary(result); }
      catch (error) { toast.error(error.message); }
      finally { setLoading(false); }
    })();
  }, [api]);
  if (loading) return <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin"/></div>;
  if (!summary?.tenancy) return <Card><CardContent className="py-12 text-center text-slate-500">No active tenancy is linked to this account.</CardContent></Card>;
  return <div className="grid gap-4 md:grid-cols-2">
    <Card><CardHeader><CardTitle>{summary.tenant.name}</CardTitle><CardDescription>My personal tenancy dashboard</CardDescription></CardHeader><CardContent className="space-y-2 text-sm">
      <div><strong>Property:</strong> {summary.property?.name || summary.property?.address_line1}</div>
      <div><strong>Address:</strong> {[summary.property?.address_line1, summary.property?.city, summary.property?.postcode].filter(Boolean).join(', ')}</div>
      {summary.building && <div><strong>Building:</strong> {summary.building.name}</div>}
      {summary.building_properties?.length > 0 && <div><strong>Units in this building:</strong> {summary.building_properties.map((property) => property.unit_name || property.name || property.address_line1).join(', ')}</div>}
      <div><strong>Landlord:</strong> {summary.landlord?.name || 'Not provided'}</div>
      {summary.landlord?.phone && <div><strong>Phone:</strong> {summary.landlord.phone}</div>}
      {summary.room && <div><strong>Assigned room/unit:</strong> {summary.room.name}</div>}
      <div><strong>Tenancy:</strong> {summary.tenancy.status || 'active'}</div>
      <div><strong>Dates:</strong> {summary.tenancy.start_date || 'Not set'} – {summary.tenancy.end_date || 'Open'}</div>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>My activity</CardTitle></CardHeader><CardContent className="space-y-2 text-sm">
      <div>Unread messages: {summary.unread_messages}</div>
      <div>Unread notifications: {summary.unread_notifications}</div>
      <div>Open maintenance requests: {summary.maintenance.length}</div>
      <div>Upcoming inspections: {summary.inspections.length}</div>
    </CardContent></Card>
  </div>;
}

function TenantTenanciesPanel({ api }) {
  const [tenancies, setTenancies] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    api('tenant/tenancies')
      .then((result) => { if (active) setTenancies(result.tenancies || []); })
      .catch((error) => { if (active) toast.error(error.message || 'Unable to load your tenancy'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api]);

  if (loading) return <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin"/></div>;
  if (!tenancies.length) return <Card><CardContent className="py-12 text-center text-slate-500">No active tenancy is linked to this account.</CardContent></Card>;
  return <div className="space-y-4">{tenancies.map((tenancy) => (
    <Card key={tenancy.id}>
      <CardHeader>
        <CardTitle>{tenancy.property?.name || tenancy.property?.unit_name || tenancy.building?.name || 'My tenancy'}</CardTitle>
        <CardDescription>{tenancy.scope?.replaceAll('_', ' ') || 'property'} · {tenancy.status}</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 text-sm sm:grid-cols-2">
        <div><strong>Address:</strong> {[tenancy.property?.address_line1 || tenancy.building?.address_line1, tenancy.property?.city, tenancy.property?.postcode].filter(Boolean).join(', ') || 'Not provided'}</div>
        <div><strong>Dates:</strong> {tenancy.start_date || 'Not set'} – {tenancy.end_date || 'Open'}</div>
        <div><strong>Rent:</strong> {tenancy.rent_amount == null ? 'Not set' : `£${tenancy.rent_amount} / ${tenancy.rent_frequency || 'monthly'}`}</div>
        <div><strong>Deposit:</strong> {tenancy.deposit_amount == null ? 'Not set' : `£${tenancy.deposit_amount}`}</div>
        {tenancy.occupant && <div><strong>Occupant:</strong> {[tenancy.occupant.first_name, tenancy.occupant.last_name].filter(Boolean).join(' ') || tenancy.occupant.email}</div>}
        {tenancy.building && <div><strong>Building:</strong> {tenancy.building.name}</div>}
      </CardContent>
    </Card>
  ))}</div>;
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

function RentLedgerTab({ api }) {
  const [ledger, setLedger] = useState([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    (async () => {
      try { const result = await api('rent/ledger'); setLedger(result.ledger || []); }
      catch (error) { toast.error(error.message); }
      finally { setLoading(false); }
    })();
  }, [api]);
  return <Card><CardHeader><CardTitle>Rent ledger</CardTitle><CardDescription>Recorded payments are not bank-confirmed until marked approved.</CardDescription></CardHeader><CardContent>
    {loading ? <Loader2 className="h-5 w-5 animate-spin"/> : ledger.length === 0 ? <p className="text-sm text-slate-500">No tenancy rent records.</p> : <div className="space-y-3">{ledger.map((row) => <div key={row.tenancy_id} className="rounded-lg border p-4 space-y-2"><div className="flex flex-wrap justify-between gap-2"><div><div className="font-semibold">£{row.rent_amount || 0} / {row.rent_frequency}</div><div className="text-xs text-slate-500">Tenancy {row.tenancy_id}</div></div><Badge className={row.arrears ? 'bg-red-100 text-red-700' : 'bg-emerald-100 text-emerald-700'}>{row.arrears ? `Outstanding £${row.outstanding_balance}` : 'No outstanding balance'}</Badge></div><div className="space-y-1">{row.payment_history.length === 0 ? <p className="text-xs text-slate-500">No recorded payments.</p> : row.payment_history.map((payment) => <div key={payment.id} className="grid grid-cols-2 gap-2 rounded border px-3 py-2 text-xs sm:grid-cols-4"><span>£{payment.amount}</span><span>{payment.payment_date || 'No date'}</span><span>{payment.reference || 'No reference'}</span><span className={payment.confirmed ? 'text-emerald-700' : 'text-amber-700'}>{payment.confirmed ? 'Confirmed' : payment.status}</span></div>)}</div></div>)}</div>}
  </CardContent></Card>;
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

  return (
    <Card>
      <CardHeader>
        <CardTitle>Tenancies</CardTitle>
        <CardDescription>Review current and historical tenancies for your properties.</CardDescription>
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
                    <div className="text-sm text-slate-600">
                      {(tenancy.occupants || []).map((occupant) => occupant.email).filter(Boolean).join(', ') || tenancy.tenant_email || 'Tenant not linked'}
                    </div>
                    <div className="mt-1 text-xs capitalize text-slate-500">
                      {tenancy.scope?.replace('_', ' ') || 'property'} · {tenancy.start_date || 'Start date not set'} – {tenancy.end_date || 'Open'}
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge variant={tenancy.status === 'active' ? 'default' : 'outline'}>{tenancy.status || 'active'}</Badge>
                    {tenancy.status === 'active' && (
                      <Button type="button" size="sm" variant="outline" onClick={() => endTenancy(tenancy)}>End tenancy</Button>
                    )}
                  </div>
                </div>
                {tenancy.rent_amount != null && (
                  <div className="mt-2 text-sm text-slate-600">Rent: £{tenancy.rent_amount} / {tenancy.rent_frequency || 'monthly'}</div>
                )}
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
      await api(`applications/${applicationId}`, { method: 'PATCH', body: JSON.stringify({ status }) });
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
                      {['approved','declined','reviewing'].map((next) => (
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

function PaymentsTab({ api, profile, properties }) {
  const [payments, setPayments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [tenancies, setTenancies] = useState([]);
  const [form, setForm] = useState({ tenancy_id: '', amount: '', payment_date: '', rent_period: '', reference: '', proof_text: '', idempotency_key: '' });
  const [proofFile, setProofFile] = useState(null);
  const [rejectionReason, setRejectionReason] = useState({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      const result = await api('payments');
      setPayments(result.payments || []);
    } catch (err) {
      toast.error(err.message);
    } finally { setLoading(false); }
  }, [api]);

  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (profile?.role !== 'tenant') {
      setTenancies([]);
      return undefined;
    }

    let active = true;
    (async () => {
      try {
        const details = await Promise.all(properties.map((property) => api(`properties/${property.id}`)));
        const linkedTenancies = details.flatMap((detail) => (
          (detail.tenancies || [])
            .filter((tenancy) => tenancy.status === 'active')
            .map((tenancy) => ({
              ...tenancy,
              property_label: detail.property?.name || detail.property?.address_line1 || 'Property',
            }))
        ));
        if (active) setTenancies(linkedTenancies);
      } catch (error) {
        if (active) toast.error(error.message || 'Unable to load your tenancies');
      }
    })();

    return () => { active = false; };
  }, [api, profile?.role, properties]);

  async function submitPayment() {
    if (!form.tenancy_id || !form.amount) { toast.error('Tenancy and amount required'); return; }
    setSaving(true);
    try {
      let proof_path = null;
      if (proofFile) {
        proof_path = (await uploadPrivateEvidence(proofFile)).path;
      }
      const idempotencyKey = form.idempotency_key || crypto.randomUUID();
      await api('payments', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          proof_path,
          idempotency_key: idempotencyKey,
        }),
      });
      toast.success('Payment evidence submitted for landlord review');
      setForm({ tenancy_id: '', amount: '', payment_date: '', rent_period: '', reference: '', proof_text: '', idempotency_key: '' });
      setProofFile(null);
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
            ? 'Submit a payment record for one of your active tenancies.'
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
                  <div><Label>Rent period</Label><Input type="month" value={form.rent_period} onChange={(e) => setForm({ ...form, rent_period: e.target.value })} /></div>
                  <div><Label>Payment evidence</Label><Input type="file" accept="image/*,application/pdf" onChange={(e) => setProofFile(e.target.files?.[0] || null)} /></div>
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
                    <div className="text-right text-xs text-slate-500">{payment.status}</div>
                  </div>
                  <div className="mt-2 text-sm text-slate-600">Date: {payment.payment_date || 'N/A'}</div>
                  {payment.reference ? <div className="text-sm text-slate-600">Reference: {payment.reference}</div> : null}
                  {payment.rejection_reason ? <div className="mt-2 text-sm text-red-700">Rejection reason: {payment.rejection_reason}</div> : null}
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

function ChatTab({ api, profile, properties }) {
  const [tenancies, setTenancies] = useState([]);
  const [selectedTenancyId, setSelectedTenancyId] = useState('');

  const [messages, setMessages] = useState([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');

  useEffect(() => {
    (async () => {
      try {
        const propertyIds = properties.map((property) => property.id);
        for (const propertyId of propertyIds) {
          const result = await api(`properties/${propertyId}`);
          for (const tenancy of result.tenancies || []) {
            setTenancies((current) => current.some((item) => item.id === tenancy.id) ? current : [...current, { ...tenancy, property_name: result.property?.name || result.property?.address_line1 }]);
          }
        }
      } catch (error) { toast.error(error.message); }
    })();
  }, [api, properties]);
  useEffect(() => {
    if (!selectedTenancyId && tenancies.length) setSelectedTenancyId(tenancies[0].id);
  }, [tenancies, selectedTenancyId]);

  const loadMessages = useCallback(async () => {
    if (!selectedTenancyId) {
      setMessages([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const result = await api(`messages?tenancy_id=${encodeURIComponent(selectedTenancyId)}`);
      setMessages((result.messages || []).sort((a, b) => new Date(a.created_at) - new Date(b.created_at)));
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api, selectedTenancyId]);

  useEffect(() => {
    loadMessages();
  }, [loadMessages]);

  useEffect(() => {
    if (!selectedTenancyId) return;
    const channel = supabase.channel(`chat-messages-${selectedTenancyId}`)
      .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: `tenancy_id=eq.${selectedTenancyId}` }, (payload) => {
        loadMessages();
      })
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [selectedTenancyId, loadMessages]);

  async function sendMessage() {
    if (!selectedTenancyId) {
      toast.error('Select a tenancy before sending a message');
      return;
    }
    if (!input.trim()) {
      toast.error('Message text required');
      return;
    }
    setSending(true);
    try {
      await api('messages', { method: 'POST', body: JSON.stringify({ tenancy_id: selectedTenancyId, content: input.trim() }) });
      setInput('');
    } catch (err) {
      toast.error(err.message);
    } finally {
      setSending(false);
    }
  }

  return (
    <Card className="h-full flex flex-col">
      <CardHeader>
        <CardTitle>Realtime chat</CardTitle>
        <CardDescription>Chat with the landlord or tenant for this property in real time.</CardDescription>
      </CardHeader>
      <CardContent className="flex-1 min-h-0 flex flex-col gap-4 overflow-hidden">
        <div className="grid gap-4 mb-6 flex-shrink-0">
          <div>
            <Label>Tenancy</Label>
            <Select value={selectedTenancyId} onValueChange={(value) => setSelectedTenancyId(value)}>
              <SelectTrigger><SelectValue placeholder="Select tenancy" /></SelectTrigger>
              <SelectContent>
                {tenancies.map((tenancy) => (
                  <SelectItem key={tenancy.id} value={tenancy.id}>{tenancy.property_name || 'Property'} · {tenancy.scope === 'room' ? 'Individual room' : tenancy.scope === 'flat_unit' ? 'Individual flat/unit' : tenancy.scope === 'building' ? 'Whole building' : 'Standalone property'}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {!selectedTenancyId ? (
          <div className="text-center py-8 text-slate-500">Select a tenancy to start the chat.</div>
        ) : loading ? (
          <div className="text-center py-8 text-slate-500"><Loader2 className="inline-block h-5 w-5 animate-spin mr-2"/>Loading messages...</div>
        ) : (
          <div className="flex-1 min-h-0 flex flex-col gap-4 overflow-hidden">
            <div className="rounded-2xl border border-slate-200 bg-slate-50 p-4 flex-shrink-0">
              <div className="text-sm text-slate-500">Private tenancy conversation</div>
              <div className="font-semibold text-slate-900">{tenancies.find((tenancy) => tenancy.id === selectedTenancyId)?.property_name || 'Selected tenancy'}</div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto space-y-3 px-2 pb-2">
              {messages.length === 0 ? (
                <div className="text-center py-12 text-slate-500">No messages yet for this property.</div>
              ) : messages.map((message) => {
                const isMine = message.sender_id === profile?.id || message.sender?.id === profile?.id;
                return (
                  <div key={message.id} className={`flex ${isMine ? 'justify-end' : 'justify-start'}`}>
                    <div className={`max-w-[85%] rounded-2xl p-3 ${isMine ? 'bg-brand-500 text-white' : 'bg-slate-100 text-slate-900'}`}>
                      <div className="text-xs font-medium uppercase tracking-wide text-slate-500 mb-1">{isMine ? 'You' : message.sender_name || message.sender?.name || message.sender?.email || 'Partner'}</div>
                      <div className="whitespace-pre-wrap text-sm">{message.content}</div>
                      <div className="mt-2 text-[11px] text-slate-500 text-right">{new Date(message.created_at).toLocaleString()}</div>
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="grid gap-3 flex-shrink-0 sticky bottom-0 bg-white/95 dark:bg-slate-950/95 border-t border-slate-200 dark:border-slate-800 pt-3">
              <Textarea rows={3} value={input} onChange={(e) => setInput(e.target.value)} placeholder="Type your message here..." />
              <div className="flex justify-end">
                <Button onClick={sendMessage} disabled={sending} className="bg-brand-500 hover:bg-brand-600 text-white">
                  {sending ? 'Sending...' : 'Send message'}
                </Button>
              </div>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function Dashboard({ user, profile, onSignOut, loc, updateLoc }) {
  const router = useRouter();
  const lang = loc?.language || 'en';
  const [properties, setProperties] = useState([]);
  const [stats, setStats] = useState({ properties: 0, tenancies: 0, openIssues: 0, expiringCompliance: 0 });
  const [planInfo, setPlanInfo] = useState(null);
  const [loading, setLoading] = useState(true);
  const [copilotOpen, setCopilotOpen] = useState(false);

  const roleLabel = profile?.role === 'landlord'
    ? t('landlord', lang)
    : profile?.role === 'tenant'
      ? t('tenant', lang)
      : profile?.role;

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
      const pr = await api('properties');
      setProperties(pr.properties || []);
      if (profile?.role === 'landlord') {
        const [iss, comp, propertyDetails] = await Promise.all([
          api('issues'),
          api('compliance'),
          Promise.all((pr.properties || []).map((property) => api(`properties/${property.id}`))),
        ]);
        const totalTenancies = propertyDetails.reduce((total, detail) => total + (detail.tenancies || []).length, 0);
        const openIssues = (iss.issues || []).filter((issue) => issue.status !== 'closed').length;
        const expiringCompliance = (comp.compliance || []).filter((item) => {
          if (!item.expiry_date) return false;
          const daysUntilExpiry = Math.ceil((new Date(item.expiry_date) - new Date()) / (1000 * 60 * 60 * 24));
          return daysUntilExpiry < 60;
        }).length;
        setStats({
          properties: (pr.properties || []).length,
          tenancies: totalTenancies,
          openIssues,
          expiringCompliance,
        });
      }
    } catch (e) { toast.error(e.message); }
    setLoading(false);
  }, [profile?.role]);
  useEffect(() => { loadAll(); loadPlanInfo(); }, [loadAll, loadPlanInfo]);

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

        <Tabs defaultValue={profile?.role === 'landlord' ? 'dashboard' : 'tenant-dashboard'}>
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
                <TabsTrigger value="issues"><Wrench className="h-4 w-4 mr-2"/>Issues</TabsTrigger>
                <TabsTrigger value="damage"><Camera className="h-4 w-4 mr-2"/>Damage comparison</TabsTrigger>
                <TabsTrigger value="rent"><Calendar className="h-4 w-4 mr-2"/>Rent estimates</TabsTrigger>
                <TabsTrigger value="copilot"><Bot className="h-4 w-4 mr-2"/>AI Co-Pilot</TabsTrigger>
                <TabsTrigger value="disputes"><FileText className="h-4 w-4 mr-2"/>Disputes</TabsTrigger>
                <TabsTrigger value="chat"><MessageSquare className="h-4 w-4 mr-2"/>Messages</TabsTrigger>
                <TabsTrigger value="notifications"><Bell className="h-4 w-4 mr-2"/>Notifications</TabsTrigger>
                <TabsTrigger value="audit"><ShieldCheck className="h-4 w-4 mr-2"/>Audit log</TabsTrigger>
                <TabsTrigger value="settings"><Mail className="h-4 w-4 mr-2"/>Settings</TabsTrigger>
              </>
            ) : (
              <>
                <TabsTrigger value="tenant-dashboard"><Home className="h-4 w-4 mr-2"/>Dashboard</TabsTrigger>
                <TabsTrigger value="properties"><Building2 className="h-4 w-4 mr-2"/>My Property</TabsTrigger>
                <TabsTrigger value="tenant-tenancy"><FileText className="h-4 w-4 mr-2"/>My Tenancy</TabsTrigger>
                <TabsTrigger value="agreements"><FileText className="h-4 w-4 mr-2"/>Agreements</TabsTrigger>
                <TabsTrigger value="rent-ledger"><Calendar className="h-4 w-4 mr-2"/>My Rent</TabsTrigger>
                <TabsTrigger value="maintenance"><Wrench className="h-4 w-4 mr-2"/>My Maintenance</TabsTrigger>
                <TabsTrigger value="documents"><FileText className="h-4 w-4 mr-2"/>My Documents</TabsTrigger>
                <TabsTrigger value="tenant-inventory"><Camera className="h-4 w-4 mr-2"/>My Inventory</TabsTrigger>
                <TabsTrigger value="chat"><MessageSquare className="h-4 w-4 mr-2"/>Messages</TabsTrigger>
                <TabsTrigger value="notifications"><Bell className="h-4 w-4 mr-2"/>Notifications</TabsTrigger>
                <TabsTrigger value="profile"><Mail className="h-4 w-4 mr-2"/>My Profile</TabsTrigger>
              </>
            )}
          </TabsList>
          {profile?.role === 'landlord' && (
            <TabsContent value="dashboard">
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6">
                <StatCard icon={Building2} label={t('properties', lang)} value={stats.properties} color="bg-blue-100 text-brand-600"/>
                <StatCard icon={Home} label={t('activeTenancies', lang)} value={stats.tenancies} color="bg-indigo-100 text-indigo-600"/>
                <StatCard icon={Wrench} label={t('openIssues', lang)} value={stats.openIssues} color="bg-emerald-100 text-emerald-600"/>
                <StatCard icon={ShieldCheck} label={t('expiringIn60', lang)} value={stats.expiringCompliance} color="bg-rose-100 text-rose-600"/>
              </div>
            </TabsContent>
          )}
          <TabsContent value="properties">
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
            ) : properties.length === 0 ? (
              <Card><CardContent className="py-12 text-center text-slate-500">
                <Building2 className="h-12 w-12 mx-auto mb-3 text-slate-300"/>
                <p>{profile?.role === 'landlord' ? 'No properties yet. Add your first one above.' : 'You have no linked property yet. Ask your landlord to add you to a tenancy.'}</p>
              </CardContent></Card>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                {properties.map((property) => <PropertyCard key={property.id} property={property} onChanged={loadAll} loc={loc} profile={profile}/>)}
              </div>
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
          <TabsContent value="chat"><ChatTab api={api} profile={profile} properties={properties} /></TabsContent>
          <TabsContent value="notifications"><NotificationsTab api={api}/></TabsContent>
          <TabsContent value="tenant-dashboard"><TenantPersonalDashboard api={api}/></TabsContent>
          <TabsContent value="tenant-tenancy">
            <div className="space-y-6">
              <TenantTenanciesPanel api={api}/>
            </div>
          </TabsContent>
          {profile?.role === 'tenant' && (
            <TabsContent value="agreements">
              <AgreementWorkflow api={api} profile={profile} properties={properties}/>
            </TabsContent>
          )}
          {profile?.role === 'tenant' && <TabsContent value="tenant-inventory"><TenantInventoriesTab api={api}/></TabsContent>}
          <TabsContent value="rent-ledger">
            <div className="space-y-4">
              <RentLedgerTab api={api}/>
              <ReceiptsTab api={api} profile={profile}/>
              <PaymentsTab api={api} profile={profile} properties={properties}/>
            </div>
          </TabsContent>
          <TabsContent value="documents"><DocumentsTab api={api} profile={profile} properties={properties} /></TabsContent>
          <TabsContent value="maintenance"><MaintenanceTab api={api} profile={profile} properties={properties} /></TabsContent>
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

function DocumentsTab({ api, profile, properties }) {
  const [documents, setDocuments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState({
    name: '',
    document_type: 'id_card',
    property_id: '',
    tenancy_id: '',
    description: '',
    raw_text: '',
    shared_with_tenant: false,
  });
  const [file, setFile] = useState(null);
  const [saving, setSaving] = useState(false);
  const [metadata, setMetadata] = useState(null);

  const loadDocuments = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api('documents');
      setDocuments(result.documents || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { loadDocuments(); }, [loadDocuments]);

  async function uploadDocument() {
    if (!form.name || !file) {
      toast.error('Name and file are required.');
      return;
    }
    setSaving(true);
    try {
      const uploaded = await uploadToBucket('documents', file);
      await api('documents', {
        method: 'POST',
        body: JSON.stringify({
          ...form,
          file_path: uploaded.path,
        }),
      });
      toast.success('Document uploaded successfully');
      setFile(null);
      setForm({ name: '', document_type: 'id_card', property_id: '', tenancy_id: '', description: '', raw_text: '', shared_with_tenant: false });
      setMetadata(null);
      loadDocuments();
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
      await api(`documents/${documentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ review_status: reviewStatus, review_comment: reviewComment }),
      });
      toast.success(reviewStatus === 'approved' ? 'Document approved' : 'Document review updated');
      loadDocuments();
    } catch (err) {
      toast.error(err.message);
    }
  }

  async function replaceDocument(documentId, replacementFile) {
    if (!replacementFile) return;
    try {
      const uploaded = await uploadToBucket('documents', replacementFile);
      await api(`documents/${documentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ file_path: uploaded.path }),
      });
      toast.success('Replacement submitted for review');
      loadDocuments();
    } catch (err) {
      toast.error(err.message);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>Document vault</CardTitle>
        <CardDescription>Store tenancy documents, ID, proof of income and certificates in one place.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Name</Label>
            <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="e.g. Passport, Payslip" />
          </div>
          <div>
            <Label>Type</Label>
            <Select value={form.document_type} onValueChange={(value) => setForm({ ...form, document_type: value })}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="id_card">ID document</SelectItem>
                <SelectItem value="income_proof">Income proof</SelectItem>
                <SelectItem value="tenancy_agreement">Tenancy agreement</SelectItem>
                <SelectItem value="certificate">Certificate</SelectItem>
                <SelectItem value="other">Other</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div>
            <Label>Property</Label>
            <Select value={form.property_id} onValueChange={(value) => setForm({ ...form, property_id: value })}>
              <SelectTrigger><SelectValue placeholder="Optional property" /></SelectTrigger>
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
          <Label>File</Label>
          <Input type="file" accept="application/pdf,image/*,text/plain" onChange={(e) => setFile(e.target.files?.[0] || null)} />
        </div>
        <div>
          <Label>Description or pasted text</Label>
          <Textarea rows={4} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} placeholder="Optional notes about the document" />
        </div>
        {profile?.role === 'landlord' && <label className="flex items-start gap-2 text-sm"><input type="checkbox" checked={form.shared_with_tenant} onChange={(event) => setForm({ ...form, shared_with_tenant: event.target.checked })}/><span>Share this document with the associated tenant</span></label>}
        <div>
          <Label>Raw text for AI extraction</Label>
          <Textarea rows={3} value={form.raw_text} onChange={(e) => setForm({ ...form, raw_text: e.target.value })} placeholder="Paste receipt content, ID text or income proof text" />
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
                      <div className="text-xs text-slate-500">{doc.document_type || 'Document'}</div>
                    </div>
                    <a href={doc.file_url} target="_blank" rel="noreferrer" className="text-sm text-brand-600 hover:underline">Download</a>
                  </div>
                  {doc.description ? <div className="mt-2 text-sm text-slate-600">{doc.description}</div> : null}
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant="outline">Review: {doc.review_status || 'approved'}</Badge>
                    {doc.shared_with_tenant && <Badge variant="outline">Shared</Badge>}
                  </div>
                  {doc.review_comment && <div className="mt-2 text-sm text-red-700">{doc.review_comment}</div>}
                  {profile?.role === 'landlord' && (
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
                  {profile?.role === 'tenant' && ['rejected', 'replacement_requested'].includes(doc.review_status) && (
                    <div className="mt-3">
                      <Label>Replacement file</Label>
                      <Input type="file" accept="application/pdf,image/*,text/plain" onChange={(event) => replaceDocument(doc.id, event.target.files?.[0])} />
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

function MaintenanceTab({ api, profile, properties }) {
  const [requests, setRequests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({ property_id: '', tenancy_id: '', title: '', description: '', photos: [] });
  const [updateMessage, setUpdateMessage] = useState({});

  const loadRequests = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api('maintenance');
      setRequests(result.maintenance_requests || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => { loadRequests(); }, [loadRequests]);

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
      setForm({ property_id: '', tenancy_id: '', title: '', description: '', photos: [] });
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

function ReceiptsTab({ api, profile }) {
  const [receipts, setReceipts] = useState([]);
  const [loading, setLoading] = useState(true);

  const loadReceipts = useCallback(async () => {
    setLoading(true);
    try {
      const result = await api('receipts');
      setReceipts(result.receipts || []);
    } catch (err) {
      toast.error(err.message);
    } finally {
      setLoading(false);
    }
  }, [api]);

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
