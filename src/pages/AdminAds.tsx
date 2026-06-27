import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  BarChart3,
  ChevronDown,
  ChevronRight,
  Columns3,
  Copy,
  Image as ImageIcon,
  Loader2,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Rocket,
  Search,
  Sparkles,
  Table2,
  Trash2,
  Upload,
  Workflow,
  X,
} from "lucide-react";

import { motion } from "framer-motion";
import DefaultLayout from "@/components/layout/DefaultLayout";
import { cn } from "@/lib/utils";
import { useAuth } from "@/contexts/AuthContext";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@/components/ui/tabs";
import { useToast } from "@/hooks/use-toast";
import { useFacebookAdsSDK, type MetaAdAccount } from "@/hooks/useFacebookAdsSDK";
import { CardV2, SectionHeadV2, PillV2 } from "@/components/autopilot/v2/SharedAtomsV2";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  useAdBacklogPerformance,
  type AdBacklogPerformanceRange,
  type AdPerformanceRow as GA4AdPerfRow,
} from "@/hooks/useAdBacklogPerformance";

// ============================================================================
// Performance tab — types, helpers, hooks, sub-components
// ============================================================================

interface AdPerformanceRow {
  ad_id: string;
  ad_name: string | null;
  ad_set_id: string | null;
  ad_set_name: string | null;
  campaign_id: string | null;
  campaign_name: string | null;
  // ad_backlog.id derived from each Meta ad's destination URL (?ad_id=N)
  // during meta-pull. Same key GA4 uses, so duplicates from "Duplicate to
  // new ad set" auto-resolve to the original backlog row instead of needing
  // a separate launched_ad_id ↔ backlog mapping that breaks for dupes.
  backlog_id: number | null;
  spend_7d: number | null;
  impressions_7d: number | null;
  clicks_7d: number | null;
  ctr_7d: number | null;
  video_p25_7d: number | null;
  video_p100_7d: number | null;
  hook_retention_7d: number | null;
  avg_frequency_7d: number | null;
  days_with_data: number | null;
  // Dynamic result metric — mirrors Ads Manager's "Results" column.
  // optimization_goal + custom_event_type come from the ad set
  // (OFFSITE_CONVERSIONS + START_TRIAL for FaceFWD right now). The pull
  // fn maps these to a concrete action_type (offsite_conversion.fb_pixel_start_trial)
  // and the view sums just that action_type. One metric per ad, labeled
  // dynamically. No more 5-metric fixed stack.
  optimization_goal: string | null;
  custom_event_type: string | null;
  result_action_type: string | null;
  results_7d: number | null;
  cost_per_result_7d: number | null;
  landing_page_views_7d: number | null;
  // Full-funnel per-stage counts (RPC get_ad_performance_signals). StartTrial is
  // fired as a CUSTOM pixel event for FaceFWD, so start_trial_7d sums
  // offsite_conversion.fb_pixel_custom (the standard fb_pixel_start_trial fires 0).
  view_content_7d: number | null;
  start_trial_7d: number | null;
  lead_7d: number | null;
  purchase_7d: number | null;
  target_ctr_pct: number | null;
  target_hook_retention_pct: number | null;
  target_frequency_max: number | null;
  min_spend_to_judge: number | null;
  min_days_to_judge: number | null;
}

interface CronRunRow {
  job_name: string;
  run_date: string;
  started_at: string | null;
  completed_at: string | null;
  row_count: number | null;
  error_text: string | null;
}

type StatusHint = "Learning" | "Kill" | "Pause" | "Scale" | "Watch" | "OK";

type SortKey =
  | "ad_name"
  | "campaign_name"
  | "ad_set_name"
  | "spend_7d"
  | "ctr_7d"
  | "hook_retention_7d"
  | "avg_frequency_7d"
  | "days_with_data"
  | "status";

type SortDir = "asc" | "desc";

type RecAction = "pause" | "kill" | "scale" | "investigate" | "watch";

// Mirrors the `date_range` values accepted by supabase/functions/meta-pull-insights.
// "custom" is a client-only sentinel that swaps the preset for since/until dates
// in the payload; the edge function never sees the string "custom".
type MetaDateRange = "today" | "yesterday" | "last_7_days" | "last_30_days" | "last_90_days" | "maximum" | "custom";
const META_DATE_RANGES: { value: MetaDateRange; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "last_7_days", label: "Last 7 days" },
  { value: "last_30_days", label: "Last 30 days" },
  { value: "last_90_days", label: "Last 90 days" },
  { value: "maximum", label: "All time" },
  { value: "custom", label: "Custom range…" },
];

// Local-date YYYY-MM-DD. <input type="date"> returns this shape and Meta's
// time_range accepts it as-is (interpreted in ad-account timezone).
function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}
function daysAgoIso(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

interface Recommendation {
  id: number;
  ad_id: string;
  generated_at: string | null;
  generated_for_date: string;
  action: RecAction;
  priority: number | null;
  rule_signals: Record<string, unknown> | null;
  claude_reasoning: string | null;
  claude_model: string | null;
  dismissed_at: string | null;
  acted_on_at: string | null;
  action_taken: string | null;
  // Joined/derived fields
  ad_name?: string | null;
  campaign_name?: string | null;
}

interface VariantProposal {
  id: number;
  parent_ad_id: string;
  generated_at: string;
  angle: string | null;
  proposed_hook: string | null;
  proposed_body: string | null;
  proposed_cta: string | null;
  rationale: string | null;
  claude_model: string | null;
  used: boolean | null;
}

interface RecFilters {
  showDismissed?: boolean;
  showActedOn?: boolean;
}

interface GenerateRecsResponse {
  success?: boolean;
  flagged_count?: number;
  recommendations_upserted?: number;
  variants_inserted?: number;
  claude_called?: boolean;
  [key: string]: unknown;
}

// ---------- Helpers ----------

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

function formatCurrency(n: number | null): string {
  if (n === null) return "—";
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatPct(n: number | null, digits = 2): string {
  if (n === null) return "—";
  return `${n.toFixed(digits)}%`;
}

function formatNumber(n: number | null, digits = 2): string {
  if (n === null) return "—";
  return n.toFixed(digits);
}

function formatInt(n: number | null): string {
  if (n === null) return "—";
  return Math.round(n).toString();
}

function relativeTime(iso: string | null): string {
  if (!iso) return "never";
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return "unknown";
  const now = Date.now();
  const diffMs = now - then;
  const diffMin = Math.round(diffMs / 60_000);
  const diffHr = Math.round(diffMs / 3_600_000);
  const diffDay = Math.round(diffMs / 86_400_000);

  if (diffMin < 1) return "just now";
  if (diffMin < 60) return `${diffMin} minute${diffMin === 1 ? "" : "s"} ago`;
  if (diffHr < 24) return `${diffHr} hour${diffHr === 1 ? "" : "s"} ago`;
  if (diffDay === 1) return "yesterday";
  if (diffDay < 30) return `${diffDay} days ago`;
  const diffMonth = Math.round(diffDay / 30);
  if (diffMonth < 12) return `${diffMonth} month${diffMonth === 1 ? "" : "s"} ago`;
  const diffYear = Math.round(diffDay / 365);
  return `${diffYear} year${diffYear === 1 ? "" : "s"} ago`;
}

function isStale(iso: string | null): boolean {
  if (!iso) return true;
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return true;
  return Date.now() - then > 24 * 60 * 60 * 1000;
}

function ctrColor(ctr: number | null, target: number | null): string {
  if (ctr === null || target === null || target <= 0) return "";
  if (ctr < target * 0.5) return "text-red-400";
  if (ctr <= target * 1.2) return "text-yellow-400";
  return "text-green-400";
}

function hookColor(hook: number | null, target: number | null): string {
  if (hook === null || target === null || target <= 0) return "";
  if (hook < target * 0.5) return "text-red-400";
  if (hook <= target * 1.2) return "text-yellow-400";
  return "text-green-400";
}

function frequencyColor(freq: number | null, max: number | null): string {
  if (freq === null || max === null) return "";
  if (freq > max) return "text-red-400";
  return "";
}

function statusHint(row: AdPerformanceRow): StatusHint {
  const spend = row.spend_7d ?? 0;
  const minSpend = row.min_spend_to_judge ?? 0;
  if (spend < minSpend) return "Learning";

  const ctr = row.ctr_7d;
  const hook = row.hook_retention_7d;
  const freq = row.avg_frequency_7d;
  const ctrTarget = row.target_ctr_pct;
  const hookTarget = row.target_hook_retention_pct;
  const freqMax = row.target_frequency_max;

  // Treat target=0 same as null — otherwise ratio = Infinity and every ad flags Scale.
  const ctrRatio = ctr !== null && ctrTarget !== null && ctrTarget > 0 ? ctr / ctrTarget : null;
  const hookRatio = hook !== null && hookTarget !== null && hookTarget > 0 ? hook / hookTarget : null;

  // Kill: both severely under
  const killFlag =
    (ctrRatio !== null && ctrRatio < 0.3) || (hookRatio !== null && hookRatio < 0.3);
  if (killFlag) return "Kill";

  // Scale: both strong, frequency healthy
  const scaleFlag =
    ctrRatio !== null &&
    ctrRatio > 1.2 &&
    hookRatio !== null &&
    hookRatio > 1.3 &&
    (freqMax === null || freq === null || freq < freqMax);
  if (scaleFlag) return "Scale";

  // Pause: under but not catastrophic
  const pauseFlag =
    (ctrRatio !== null && ctrRatio < 0.5) || (hookRatio !== null && hookRatio < 0.5);
  if (pauseFlag) return "Pause";

  // Watch: frequency maxed out, or soft underperformance
  const freqFlag = freqMax !== null && freq !== null && freq > freqMax;
  if (freqFlag) return "Watch";

  return "OK";
}

function recActionClasses(a: RecAction): string {
  switch (a) {
    case "scale":
      return "bg-green-500/15 text-green-400 border-green-500/30";
    case "pause":
      return "bg-yellow-500/15 text-yellow-400 border-yellow-500/30";
    case "kill":
      return "bg-red-500/15 text-red-400 border-red-500/30";
    case "investigate":
      return "bg-magenta/15 text-magenta border-magenta/30";
    case "watch":
    default:
      return "bg-muted text-muted-foreground border-border";
  }
}

function recActionLabel(a: RecAction): string {
  switch (a) {
    case "scale":
      return "Scale";
    case "pause":
      return "Pause";
    case "kill":
      return "Kill";
    case "investigate":
      return "Investigate";
    case "watch":
      return "Watch";
    default:
      return a;
  }
}

// Returns age of the ISO timestamp in hours (null if unknown).
function hoursSince(iso: string | null): number | null {
  if (!iso) return null;
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return null;
  return (Date.now() - then) / 3_600_000;
}

function todayUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function statusClasses(s: StatusHint): string {
  switch (s) {
    case "Kill":
      return "bg-red-500/15 text-red-400 border-red-500/30";
    case "Pause":
      return "bg-orange-500/15 text-orange-400 border-orange-500/30";
    case "Scale":
      return "bg-green-500/15 text-green-400 border-green-500/30";
    case "Watch":
      return "bg-yellow-500/15 text-yellow-400 border-yellow-500/30";
    case "Learning":
      return "bg-blue-500/15 text-blue-400 border-blue-500/30";
    case "OK":
    default:
      return "bg-muted text-muted-foreground border-border";
  }
}

// ---------- Hooks ----------

// meta_ad_id → ad_backlog.id, primarily for legacy rows where the perf
// function returned null backlog_id (pre-cache pull, or ad URL not parseable).
// Source order: meta_ad_url_cache (URL-derived, covers Meta dupes) →
// ad_backlog.launched_ad_id (covers original launches not yet re-pulled).
// AdPerformanceRow.backlog_id is the preferred source — this map is a
// fallback for the brief window before the next meta-pull populates the cache.
function useLaunchedAdBacklogMap() {
  return useQuery({
    queryKey: ["admin-ads", "launched-backlog-map"],
    queryFn: async (): Promise<Map<string, number>> => {
      const map = new Map<string, number>();
      const { data: cacheRows } = await supabase
        .from("meta_ad_url_cache")
        .select("meta_ad_id, backlog_id")
        .not("backlog_id", "is", null);
      for (const row of (cacheRows ?? []) as Array<{ meta_ad_id: string; backlog_id: number }>) {
        if (row.meta_ad_id && row.backlog_id != null) map.set(row.meta_ad_id, row.backlog_id);
      }
      const { data: backlogRows, error } = await supabase
        .from("ad_backlog")
        .select("id, launched_ad_id")
        .not("launched_ad_id", "is", null);
      if (error) throw error;
      for (const row of (backlogRows ?? []) as Array<{ id: number; launched_ad_id: string | null }>) {
        if (row.launched_ad_id && !map.has(row.launched_ad_id)) {
          map.set(row.launched_ad_id, row.id);
        }
      }
      return map;
    },
    staleTime: 60_000,
  });
}

// Reads ad performance signals over a parameterized window. Both args are
// optional — if omitted, defaults to the last 7 days inclusive of today
// (matches the edge function's resolveWindow + the legacy view behavior),
// which is what the page header rollup wants. The PerformanceTab passes
// explicit since/until so its row list reflects whichever date range the
// admin selected in the dropdown.
function useAdPerformance(since?: string, until?: string, adAccountId?: string | null) {
  return useQuery({
    // Cache key includes the window AND the connected ad account so swapping
    // either the dropdown or the connection refetches with the right scope.
    queryKey: ["admin-ads", "perf", since ?? "default-7d", until ?? "today", adAccountId ?? "all"],
    queryFn: async (): Promise<AdPerformanceRow[]> => {
      const today = todayIso();
      const resolvedUntil = until ?? today;
      const resolvedSince = since ?? daysAgoIso(6);
      const rpcArgs: Record<string, unknown> = {
        p_since: resolvedSince,
        p_until: resolvedUntil,
      };
      if (adAccountId) rpcArgs.p_ad_account_id = adAccountId;
      const { data, error } = await supabase.rpc("get_ad_performance_signals", rpcArgs);

      if (error) throw error;

      return (data ?? []).map((r: Record<string, unknown>) => ({
        ad_id: String(r.ad_id ?? ""),
        ad_name: (r.ad_name as string) ?? null,
        ad_set_id: (r.ad_set_id as string) ?? null,
        ad_set_name: (r.ad_set_name as string) ?? null,
        campaign_id: (r.campaign_id as string) ?? null,
        campaign_name: (r.campaign_name as string) ?? null,
        backlog_id: toNumberOrNull(r.backlog_id),
        spend_7d: toNumberOrNull(r.spend_7d),
        impressions_7d: toNumberOrNull(r.impressions_7d),
        clicks_7d: toNumberOrNull(r.clicks_7d),
        ctr_7d: toNumberOrNull(r.ctr_7d),
        video_p25_7d: toNumberOrNull(r.video_p25_7d),
        video_p100_7d: toNumberOrNull(r.video_p100_7d),
        hook_retention_7d: toNumberOrNull(r.hook_retention_7d),
        avg_frequency_7d: toNumberOrNull(r.avg_frequency_7d),
        days_with_data: toNumberOrNull(r.days_with_data),
        optimization_goal: (r.optimization_goal as string) ?? null,
        custom_event_type: (r.custom_event_type as string) ?? null,
        result_action_type: (r.result_action_type as string) ?? null,
        results_7d: toNumberOrNull(r.results_7d),
        cost_per_result_7d: toNumberOrNull(r.cost_per_result_7d),
        landing_page_views_7d: toNumberOrNull(r.landing_page_views_7d),
        view_content_7d: toNumberOrNull(r.view_content_7d),
        start_trial_7d: toNumberOrNull(r.start_trial_7d),
        lead_7d: toNumberOrNull(r.lead_7d),
        purchase_7d: toNumberOrNull(r.purchase_7d),
        target_ctr_pct: toNumberOrNull(r.target_ctr_pct),
        target_hook_retention_pct: toNumberOrNull(r.target_hook_retention_pct),
        target_frequency_max: toNumberOrNull(r.target_frequency_max),
        min_spend_to_judge: toNumberOrNull(r.min_spend_to_judge),
        min_days_to_judge: toNumberOrNull(r.min_days_to_judge),
      }));
    },
    staleTime: 60_000,
  });
}

function useLastInsightsPull() {
  return useQuery({
    queryKey: ["admin-ads", "last-pull"],
    queryFn: async (): Promise<CronRunRow | null> => {
      const { data, error } = await supabase
        .from("meta_cron_runs")
        .select("job_name, run_date, started_at, completed_at, row_count, error_text")
        .eq("job_name", "meta-pull-insights")
        .order("run_date", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data) return null;
      return {
        job_name: String(data.job_name),
        run_date: String(data.run_date),
        started_at: (data.started_at as string) ?? null,
        completed_at: (data.completed_at as string) ?? null,
        row_count: toNumberOrNull(data.row_count),
        error_text: (data.error_text as string) ?? null,
      };
    },
    staleTime: 60_000,
  });
}

function useRecommendations(filters: RecFilters) {
  return useQuery({
    queryKey: ["admin-ads", "recs", filters],
    queryFn: async (): Promise<Recommendation[]> => {
      const today = todayUtcDate();
      let query = supabase
        .from("ad_recommendations")
        .select(
          "id, ad_id, generated_at, generated_for_date, action, priority, rule_signals, claude_reasoning, claude_model, dismissed_at, acted_on_at, action_taken",
        )
        .eq("generated_for_date", today);

      if (!filters.showDismissed) query = query.is("dismissed_at", null);
      if (!filters.showActedOn) query = query.is("acted_on_at", null);

      query = query
        .order("priority", { ascending: true })
        .order("generated_at", { ascending: false });

      const { data, error } = await query;
      if (error) throw error;

      return (data ?? []).map((r: Record<string, unknown>) => ({
        id: Number(r.id ?? 0),
        ad_id: String(r.ad_id ?? ""),
        generated_at: (r.generated_at as string) ?? null,
        generated_for_date: String(r.generated_for_date ?? today),
        action: ((r.action as string) ?? "watch") as RecAction,
        priority: toNumberOrNull(r.priority),
        rule_signals: (r.rule_signals as Record<string, unknown> | null) ?? null,
        claude_reasoning: (r.claude_reasoning as string) ?? null,
        claude_model: (r.claude_model as string) ?? null,
        dismissed_at: (r.dismissed_at as string) ?? null,
        acted_on_at: (r.acted_on_at as string) ?? null,
        action_taken: (r.action_taken as string) ?? null,
      }));
    },
    staleTime: 30_000,
  });
}

function useVariants(adIds: string[]) {
  const key = adIds.slice().sort().join(",");
  return useQuery({
    queryKey: ["admin-ads", "variants", key],
    enabled: adIds.length > 0,
    queryFn: async (): Promise<VariantProposal[]> => {
      const { data, error } = await supabase
        .from("ad_variant_proposals")
        .select(
          "id, parent_ad_id, generated_at, angle, proposed_hook, proposed_body, proposed_cta, rationale, claude_model, used",
        )
        .in("parent_ad_id", adIds)
        .order("parent_ad_id", { ascending: true })
        .order("generated_at", { ascending: false });

      if (error) throw error;

      const rows: VariantProposal[] = (data ?? []).map((r: Record<string, unknown>) => ({
        id: Number(r.id ?? 0),
        parent_ad_id: String(r.parent_ad_id ?? ""),
        generated_at: String(r.generated_at ?? ""),
        angle: (r.angle as string) ?? null,
        proposed_hook: (r.proposed_hook as string) ?? null,
        proposed_body: (r.proposed_body as string) ?? null,
        proposed_cta: (r.proposed_cta as string) ?? null,
        rationale: (r.rationale as string) ?? null,
        claude_model: (r.claude_model as string) ?? null,
        used: (r.used as boolean) ?? null,
      }));

      // Keep only the latest generation batch per parent_ad_id.
      const latestPerParent = new Map<string, string>();
      for (const r of rows) {
        const prev = latestPerParent.get(r.parent_ad_id);
        if (!prev || r.generated_at > prev) {
          latestPerParent.set(r.parent_ad_id, r.generated_at);
        }
      }
      return rows.filter(
        (r) => latestPerParent.get(r.parent_ad_id) === r.generated_at,
      );
    },
    staleTime: 60_000,
  });
}

function useLastRecsRun() {
  return useQuery({
    queryKey: ["admin-ads", "last-recs"],
    queryFn: async (): Promise<CronRunRow | null> => {
      const { data, error } = await supabase
        .from("meta_cron_runs")
        .select("job_name, run_date, started_at, completed_at, row_count, error_text")
        .eq("job_name", "meta-generate-recommendations")
        .order("run_date", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data) return null;
      return {
        job_name: String(data.job_name),
        run_date: String(data.run_date),
        started_at: (data.started_at as string) ?? null,
        completed_at: (data.completed_at as string) ?? null,
        row_count: toNumberOrNull(data.row_count),
        error_text: (data.error_text as string) ?? null,
      };
    },
    staleTime: 60_000,
  });
}

interface AccountOverviewRow {
  run_date: string;
  overview_text: string;
  claude_model: string | null;
  signals_row_count: number | null;
  generated_at: string;
}

function useLatestOverview() {
  return useQuery({
    queryKey: ["admin-ads", "latest-overview"],
    queryFn: async (): Promise<AccountOverviewRow | null> => {
      const { data, error } = await supabase
        .from("ad_account_overviews")
        .select("run_date, overview_text, claude_model, signals_row_count, generated_at")
        .order("generated_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      if (error) throw error;
      if (!data) return null;
      return {
        run_date: String(data.run_date),
        overview_text: String(data.overview_text),
        claude_model: (data.claude_model as string) ?? null,
        signals_row_count: toNumberOrNull(data.signals_row_count),
        generated_at: String(data.generated_at),
      };
    },
    staleTime: 60_000,
  });
}

function usePauseActivateMutation() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (vars: {
      ad_id: string;
      action: "pause" | "activate";
      recommendation_id?: number;
    }) => {
      const { data, error } = await supabase.functions.invoke("admin-meta-mutate", {
        body: {
          ad_id: vars.ad_id,
          action: vars.action,
          recommendation_id: vars.recommendation_id,
        },
      });
      if (error) throw error;
      return data;
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "recs"] });
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "perf"] });
      const verb = vars.action === "pause" ? "Paused" : "Activated";
      toast({ title: `${verb} ad`, description: vars.ad_id });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: "Mutation failed", description: msg, variant: "destructive" });
    },
  });
}

function useDismissMutation() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (vars: { dismiss_recommendation_id: number }) => {
      const { data, error } = await supabase.functions.invoke("admin-meta-mutate", {
        body: { dismiss_recommendation_id: vars.dismiss_recommendation_id },
      });
      if (error) throw error;
      return data;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "recs"] });
      toast({ title: "Dismissed" });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: "Dismiss failed", description: msg, variant: "destructive" });
    },
  });
}

// Mutation payload — mirrors the body the meta-generate-recommendations
// edge function accepts. Custom { since, until } overrides the date_range
// preset when both are provided. Caller decides which to send.
interface RegenerateVars {
  date_range?: string;
  since?: string;
  until?: string;
}

function useRegenerateMutation() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (vars: RegenerateVars = {}): Promise<GenerateRecsResponse> => {
      const body: Record<string, unknown> = { force_refresh: true };
      if (vars.since && vars.until) {
        body.since = vars.since;
        body.until = vars.until;
      } else if (vars.date_range) {
        body.date_range = vars.date_range;
      }
      const { data, error } = await supabase.functions.invoke(
        "meta-generate-recommendations",
        { body },
      );
      if (error) throw error;
      return (data ?? {}) as GenerateRecsResponse;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "recs"] });
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "variants"] });
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "last-recs"] });
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "latest-overview"] });
      const flagged = data.flagged_count ?? 0;
      const claudeCalled = data.claude_called ? "Claude called" : "rules-only";
      toast({
        title: "Recommendations regenerated",
        description: `${flagged} flagged · ${claudeCalled}`,
      });
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      toast({ title: "Regenerate failed", description: msg, variant: "destructive" });
    },
  });
}

// ---------- Sub-components ----------

interface RecommendationCardProps {
  rec: Recommendation;
  perfMap: Map<string, AdPerformanceRow>;
  pauseActivate: ReturnType<typeof usePauseActivateMutation>;
  dismiss: ReturnType<typeof useDismissMutation>;
}

function RecommendationCard({
  rec,
  perfMap,
  pauseActivate,
  dismiss,
}: RecommendationCardProps) {
  const perf = perfMap.get(rec.ad_id);
  const adName = perf?.ad_name ?? rec.ad_id;
  const campaignName = perf?.campaign_name ?? "—";
  const truncated =
    adName.length > 260 ? `${adName.slice(0, 260)}…` : adName;

  const pendingPause =
    pauseActivate.isPending && pauseActivate.variables?.ad_id === rec.ad_id;
  const pendingDismiss =
    dismiss.isPending && dismiss.variables?.dismiss_recommendation_id === rec.id;

  const onPause = () => {
    pauseActivate.mutate({
      ad_id: rec.ad_id,
      action: "pause",
      recommendation_id: rec.id,
    });
  };
  const onMarkActivated = () => {
    pauseActivate.mutate({
      ad_id: rec.ad_id,
      action: "activate",
      recommendation_id: rec.id,
    });
  };
  const onDismiss = () => {
    dismiss.mutate({ dismiss_recommendation_id: rec.id });
  };

  const showPauseButton = rec.action === "pause" || rec.action === "kill";
  const showActivateButton = rec.action === "scale";

  return (
    <div className="rounded-[12px] border border-line-1 bg-white p-4 flex flex-col md:flex-row gap-4 shadow-[0_1px_2px_rgba(13,37,87,0.03)] hover:border-line-1 hover:shadow-[0_4px_14px_-6px_rgba(13,37,87,0.10)] transition-shadow">
      {/* Left: action badge */}
      <div className="shrink-0">
        <span
          className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${recActionClasses(
            rec.action,
          )}`}
        >
          {recActionLabel(rec.action)}
        </span>
        {rec.priority !== null && (
          <div className="text-[10px] text-muted-ink mt-1">
            P{rec.priority}
          </div>
        )}
      </div>

      {/* Middle: ad name + reasoning */}
      <div className="flex-1 min-w-0 space-y-2">
        <div>
          <div
            className="text-sm font-semibold text-deepblue truncate"
            title={adName}
          >
            {truncated}
          </div>
          <div
            className="text-xs text-muted-ink truncate"
            title={campaignName}
          >
            {campaignName}
          </div>
        </div>
        {rec.claude_reasoning ? (
          <p className="text-sm text-deepblue/90 whitespace-pre-wrap leading-[1.5]">
            {rec.claude_reasoning}
          </p>
        ) : (
          <div className="space-y-1">
            <p className="text-sm italic text-muted-ink">
              No reasoning available — rules-only recommendation
            </p>
            {rec.rule_signals && (
              <Collapsible>
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    className="text-xs text-primary hover:underline inline-flex items-center gap-1"
                  >
                    <ChevronDown className="h-3 w-3" />
                    View rule signals
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <pre className="text-[11px] bg-muted/40 border border-border rounded px-2 py-1 mt-1 overflow-x-auto whitespace-pre-wrap">
                    {JSON.stringify(rec.rule_signals, null, 2)}
                  </pre>
                </CollapsibleContent>
              </Collapsible>
            )}
          </div>
        )}
      </div>

      {/* Right: action buttons */}
      <div className="shrink-0 flex md:flex-col gap-2 md:w-36">
        {showPauseButton && (
          <Button
            size="sm"
            onClick={onPause}
            disabled={pendingPause || pendingDismiss}
          >
            {pendingPause ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
            ) : null}
            Pause ad
          </Button>
        )}
        {showActivateButton && (
          <Button
            size="sm"
            onClick={onMarkActivated}
            disabled={pendingPause || pendingDismiss}
          >
            {pendingPause ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
            ) : null}
            Mark activated
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={onDismiss}
          disabled={pendingPause || pendingDismiss}
        >
          {pendingDismiss ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin mr-1" />
          ) : null}
          Dismiss
        </Button>
      </div>
    </div>
  );
}

interface VariantCardProps {
  variant: VariantProposal;
  onCopy: (v: VariantProposal) => void;
  onMarkUsed: (v: VariantProposal) => void;
  busy?: boolean;
}

function VariantCard({ variant, onCopy, onMarkUsed, busy }: VariantCardProps) {
  const [bodyExpanded, setBodyExpanded] = useState(false);
  return (
    <div className="rounded-lg border border-border bg-card p-3 space-y-2">
      {variant.angle && (
        <Badge variant="secondary" className="text-[10px]">
          {variant.angle}
        </Badge>
      )}
      {variant.proposed_hook && (
        <div className="text-sm font-bold text-foreground">
          {variant.proposed_hook}
        </div>
      )}
      {variant.proposed_body && (
        <button
          type="button"
          onClick={() => setBodyExpanded((v) => !v)}
          className={`text-left w-full font-mono text-xs text-foreground/90 whitespace-pre-wrap ${
            bodyExpanded ? "" : "line-clamp-3"
          }`}
          title={bodyExpanded ? "Click to collapse" : "Click to expand"}
        >
          {variant.proposed_body}
        </button>
      )}
      {variant.proposed_cta && (
        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border bg-muted text-muted-foreground border-border">
          {variant.proposed_cta}
        </span>
      )}
      {variant.rationale && (
        <p className="text-[11px] text-muted-foreground italic">
          {variant.rationale}
        </p>
      )}
      <div className="flex gap-2 pt-1">
        <Button
          size="sm"
          onClick={() => onCopy(variant)}
          disabled={busy}
        >
          {busy ? (
            <Loader2 className="h-3 w-3 mr-1 animate-spin" />
          ) : (
            <Plus className="h-3 w-3 mr-1" />
          )}
          Add to backlog
        </Button>
        {/* TODO: wire mark-used once an endpoint exists that flips the
            variant's status so it drops out of the proposal list. No-op
            with a toast for now. */}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onMarkUsed(variant)}
          disabled={busy}
        >
          Mark used
        </Button>
      </div>
    </div>
  );
}

interface RecsSectionArgs {
  recsQuery: ReturnType<typeof useRecommendations>;
  visibleRecs: Recommendation[];
  recsActive: boolean;
  setRecsActive: (v: boolean) => void;
  recsShowDismissed: boolean;
  setRecsShowDismissed: (v: boolean) => void;
  recsShowActedOn: boolean;
  setRecsShowActedOn: (v: boolean) => void;
  perfMap: Map<string, AdPerformanceRow>;
  pauseActivate: ReturnType<typeof usePauseActivateMutation>;
  dismiss: ReturnType<typeof useDismissMutation>;
  regenerate: ReturnType<typeof useRegenerateMutation>;
  handleRegenerate: () => void;
  lastRunIso: string | null;
  lastRecsRun: CronRunRow | null;
}

const REC_ORDER: RecAction[] = ["scale", "pause", "kill", "investigate", "watch"];

function renderRecommendationsSection(args: RecsSectionArgs) {
  const {
    recsQuery,
    visibleRecs,
    recsActive,
    setRecsActive,
    recsShowDismissed,
    setRecsShowDismissed,
    recsShowActedOn,
    setRecsShowActedOn,
    perfMap,
    pauseActivate,
    dismiss,
    regenerate,
    handleRegenerate,
    lastRunIso,
    lastRecsRun,
  } = args;

  const rows = visibleRecs;
  const openCount = rows.filter((r) => !r.dismissed_at && !r.acted_on_at).length;

  const hoursOld = hoursSince(lastRunIso);
  const dataAgeStale = hoursOld !== null && hoursOld > 6;

  // Group rows by action in the REC_ORDER sequence.
  const grouped: Array<{ action: RecAction; items: Recommendation[] }> = REC_ORDER
    .map((action) => ({
      action,
      items: rows.filter((r) => r.action === action),
    }))
    .filter((g) => g.items.length > 0);

  // Distinguish "no rows match filters" vs "never ran today at all".
  const hasAnyData = (recsQuery.data ?? []).length > 0;

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="flex flex-col gap-0.5 min-w-0">
          <div className="text-[11px] font-bold tracking-[0.1em] uppercase text-magenta">
            What to do next
          </div>
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-magenta" />
            <h2 className="m-0 text-[16px] font-bold text-deepblue tracking-[-0.01em] leading-tight">
              Recommendations
            </h2>
            <PillV2 variant="magenta">{openCount} open</PillV2>
          </div>
        </div>
        <div className="flex items-center gap-2">
          {dataAgeStale && (
            <span className="text-xs text-muted-ink">
              (data is {Math.round(hoursOld ?? 0)}h old)
            </span>
          )}
          <Button
            size="sm"
            onClick={handleRegenerate}
            disabled={regenerate.isPending}
          >
            {regenerate.isPending ? (
              <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />
            ) : (
              <RefreshCw className="h-3.5 w-3.5 mr-2" />
            )}
            Regenerate now
          </Button>
        </div>
      </div>

      {/* Filter toggles */}
      <div className="flex items-center gap-4 text-sm">
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={recsActive}
            onChange={(e) => setRecsActive(e.target.checked)}
          />
          <span>Active</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={recsShowDismissed}
            onChange={(e) => setRecsShowDismissed(e.target.checked)}
          />
          <span>Show dismissed</span>
        </label>
        <label className="inline-flex items-center gap-1.5 cursor-pointer">
          <input
            type="checkbox"
            checked={recsShowActedOn}
            onChange={(e) => setRecsShowActedOn(e.target.checked)}
          />
          <span>Show acted-on</span>
        </label>
      </div>

      {/* Loading / error */}
      {recsQuery.isLoading && (
        <div className="rounded-[12px] border border-line-1 bg-white flex items-center justify-center p-8">
          <Loader2 className="h-5 w-5 animate-spin text-magenta-600" />
        </div>
      )}
      {recsQuery.isError && (
        <div className="rounded-[12px] border border-red-500/30 bg-red-500/5 p-4 text-sm text-red-500">
          <AlertTriangle className="h-4 w-4 inline mr-2" />
          Failed to load recommendations.
        </div>
      )}

      {/* Empty state */}
      {!recsQuery.isLoading && !recsQuery.isError && grouped.length === 0 && (
        <div className="rounded-[12px] border border-line-1 bg-white p-4 text-sm text-muted-ink">
          {hasAnyData ? (
            <>
              No recommendations match the current filters.
              {lastRecsRun && (
                <>
                  {" "}Last run {relativeTime(lastRecsRun.completed_at ?? lastRecsRun.started_at)}
                  {lastRecsRun.row_count !== null && (
                    <> — {lastRecsRun.row_count} flagged.</>
                  )}
                </>
              )}
            </>
          ) : (
            <>No recommendations yet. Click Regenerate now or wait for tomorrow&apos;s 6:45 AM run.</>
          )}
        </div>
      )}

      {/* Grouped cards */}
      {!recsQuery.isLoading && !recsQuery.isError && grouped.length > 0 && (
        <div className="space-y-4">
          {grouped.map((group) => (
            <div key={group.action} className="space-y-2">
              <h3 className="text-[11px] font-bold tracking-[0.1em] uppercase text-muted-ink">
                {recActionLabel(group.action)} · {group.items.length}
              </h3>
              <div className="grid grid-cols-1 gap-2">
                {group.items.map((rec) => (
                  <RecommendationCard
                    key={rec.id}
                    rec={rec}
                    perfMap={perfMap}
                    pauseActivate={pauseActivate}
                    dismiss={dismiss}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

interface VariantsSectionArgs {
  variants: VariantProposal[];
  perfMap: Map<string, AdPerformanceRow>;
  scaleAdIds: string[];
  onCopy: (v: VariantProposal) => void;
  onMarkUsed: (v: VariantProposal) => void;
  busyVariantId?: number | null;
}

function renderVariantsSection(args: VariantsSectionArgs) {
  const { variants, perfMap, scaleAdIds, onCopy, onMarkUsed, busyVariantId } = args;

  // Only render if there are scale-flagged recs with associated variants.
  if (scaleAdIds.length === 0 || variants.length === 0) return null;

  // Group variants by parent_ad_id.
  const groups = new Map<string, VariantProposal[]>();
  for (const v of variants) {
    const arr = groups.get(v.parent_ad_id) ?? [];
    arr.push(v);
    groups.set(v.parent_ad_id, arr);
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-col gap-0.5 min-w-0">
        <div className="text-[11px] font-bold tracking-[0.1em] uppercase text-magenta">
          AI-generated alternatives
        </div>
        <div className="flex items-center gap-2">
          <h2 className="m-0 text-[16px] font-bold text-deepblue tracking-[-0.01em] leading-tight">
            Variant proposals
          </h2>
          <PillV2 variant="magenta">{variants.length}</PillV2>
        </div>
      </div>
      <div className="space-y-4">
        {Array.from(groups.entries()).map(([parentAdId, items]) => {
          const perf = perfMap.get(parentAdId);
          const adName = perf?.ad_name ?? parentAdId;
          return (
            <div
              key={parentAdId}
              className="rounded-[12px] border border-line-1 bg-white p-3 space-y-2 shadow-[0_1px_2px_rgba(13,37,87,0.03)]"
            >
              <div
                className="text-sm font-semibold text-deepblue truncate"
                title={adName}
              >
                {adName}
              </div>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {items.map((v) => (
                  <VariantCard
                    key={v.id}
                    variant={v}
                    onCopy={onCopy}
                    onMarkUsed={onMarkUsed}
                    busy={busyVariantId === v.id}
                  />
                ))}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ============================================================================
// Backlog tab — types, helpers, hooks, sub-components
// ============================================================================

type GenerationStatus =
  | "planned"
  | "generating_scene"
  | "generating_lipsync"
  | "generating_subtitles"
  | "completed"
  | "failed";

type BacklogStatus = "planned" | "live" | "killed";

type AspectRatio = "9:16" | "1:1" | "4:3" | "16:9" | "4:5";

type BacklogSource = "manual" | "csv" | "variant";

type AdFormat = "video" | "static_image";

interface BacklogRow {
  id: number;
  external_ref: string | null;
  title: string;
  brief: string | null;
  cta_text: string | null;
  creative_spec: string | null;
  target_audience: string | null;
  status: BacklogStatus;
  generation_status: GenerationStatus;
  ad_format: AdFormat;
  template_kind: string | null;
  twin_id: string | null;
  avatar_id: string | null;
  lipsync_script: string | null;
  scene_image_id: string | null;
  scene_image_url: string | null;
  final_video_url: string | null;
  final_image_url: string | null;
  generation_error: string | null;
  aspect_ratio: AspectRatio;
  source: BacklogSource;
  variant_proposal_id: number | null;
  launched_ad_id: string | null;
  launched_at: string | null;
  headline_text: string | null;
  headline_overlay: string | null;
  headline_duration_seconds: number | null;
  headline_style_id: string | null;
  meta_primary_text: string | null;
  meta_destination_url: string | null;
  meta_link_description: string | null;
  created_at: string | null;
  updated_at: string | null;
}

// Renamed from VariantProposal to avoid collision with the Performance tab's
// VariantProposal type (which has a different shape — this one includes
// parent_ad_name and has required `used: boolean`).
interface BacklogVariantProposal {
  id: number;
  parent_ad_id: string;
  generated_at: string;
  angle: string | null;
  proposed_hook: string | null;
  proposed_body: string | null;
  proposed_cta: string | null;
  rationale: string | null;
  used: boolean;
  parent_ad_name?: string | null;
}

interface BacklogFormFields {
  title: string;
  cta_text: string;
  creative_spec: string;
  target_audience: string;
  aspect_ratio: AspectRatio;
  lipsync_script: string;
  persona_source: "twin" | "avatar" | null;
  persona_id: string | null;
  headline_text: string;
  headline_duration_seconds: number;
  scene_image_id: string | null;
  scene_image_url: string | null;
  meta_destination_url: string;
  meta_primary_text: string;
  // Static-image-specific fields. For video rows these stay empty/null
  // and are no-ops on save.
  ad_format: AdFormat;
  final_image_url: string | null;
  headline_overlay: string;
}

interface CsvRow {
  external_ref: string;
  title: string;
  brief: string;
  cta_text: string;
  creative_spec: string;
  target_audience: string;
  lipsync_script: string;
}

// ---------- Helpers ----------

function coerceAspect(v: unknown): AspectRatio {
  const s = String(v ?? "");
  if (s === "9:16" || s === "1:1" || s === "4:3" || s === "16:9" || s === "4:5") return s;
  return "9:16";
}

function coerceAdFormat(v: unknown): AdFormat {
  const s = String(v ?? "video");
  if (s === "static_image") return "static_image";
  return "video";
}

function coerceGenStatus(v: unknown): GenerationStatus {
  const s = String(v ?? "planned");
  if (
    s === "planned" ||
    s === "generating_scene" ||
    s === "generating_lipsync" ||
    s === "generating_subtitles" ||
    s === "completed" ||
    s === "failed"
  ) {
    return s;
  }
  return "planned";
}

function coerceStatus(v: unknown): BacklogStatus {
  const s = String(v ?? "planned");
  if (s === "live" || s === "killed") return s;
  return "planned";
}

function coerceSource(v: unknown): BacklogSource {
  const s = String(v ?? "manual");
  if (s === "csv" || s === "variant") return s;
  return "manual";
}

function mapBacklogRow(r: Record<string, unknown>): BacklogRow {
  const hdsRaw = r.headline_duration_seconds;
  const headline_duration_seconds =
    hdsRaw === null || hdsRaw === undefined
      ? null
      : Number.isFinite(Number(hdsRaw))
        ? Number(hdsRaw)
        : null;
  return {
    id: Number(r.id ?? 0),
    external_ref: (r.external_ref as string) ?? null,
    title: String(r.title ?? ""),
    brief: (r.brief as string) ?? null,
    cta_text: (r.cta_text as string) ?? null,
    creative_spec: (r.creative_spec as string) ?? null,
    target_audience: (r.target_audience as string) ?? null,
    status: coerceStatus(r.status),
    generation_status: coerceGenStatus(r.generation_status),
    ad_format: coerceAdFormat(r.ad_format),
    template_kind: (r.template_kind as string) ?? null,
    twin_id: (r.twin_id as string) ?? null,
    avatar_id: (r.avatar_id as string) ?? null,
    lipsync_script: (r.lipsync_script as string) ?? null,
    scene_image_id: (r.scene_image_id as string) ?? null,
    scene_image_url: (r.scene_image_url as string) ?? null,
    final_video_url: (r.final_video_url as string) ?? null,
    final_image_url: (r.final_image_url as string) ?? null,
    generation_error: (r.generation_error as string) ?? null,
    aspect_ratio: coerceAspect(r.aspect_ratio),
    source: coerceSource(r.source),
    variant_proposal_id:
      r.variant_proposal_id === null || r.variant_proposal_id === undefined
        ? null
        : Number(r.variant_proposal_id),
    launched_ad_id: (r.launched_ad_id as string) ?? null,
    launched_at: (r.launched_at as string) ?? null,
    headline_text: (r.headline_text as string) ?? null,
    headline_overlay: (r.headline_overlay as string) ?? null,
    headline_duration_seconds,
    headline_style_id: (r.headline_style_id as string) ?? null,
    meta_primary_text: (r.meta_primary_text as string) ?? null,
    meta_destination_url: (r.meta_destination_url as string) ?? null,
    meta_link_description: (r.meta_link_description as string) ?? null,
    created_at: (r.created_at as string) ?? null,
    updated_at: (r.updated_at as string) ?? null,
  };
}

function emptyFormFields(): BacklogFormFields {
  return {
    title: "",
    cta_text: "",
    creative_spec: "",
    target_audience: "",
    aspect_ratio: "9:16",
    lipsync_script: "",
    persona_source: null,
    persona_id: null,
    headline_text: "",
    headline_duration_seconds: 5,
    scene_image_id: null,
    scene_image_url: null,
    meta_destination_url: "",
    meta_primary_text: "",
    ad_format: "video",
    final_image_url: null,
    headline_overlay: "",
  };
}

function rowToFormFields(row: BacklogRow): BacklogFormFields {
  let persona_source: "twin" | "avatar" | null = null;
  let persona_id: string | null = null;
  if (row.twin_id) {
    persona_source = "twin";
    persona_id = row.twin_id;
  } else if (row.avatar_id) {
    persona_source = "avatar";
    persona_id = row.avatar_id;
  }
  return {
    title: row.title ?? "",
    cta_text: row.cta_text ?? "",
    creative_spec: row.creative_spec ?? "",
    target_audience: row.target_audience ?? "",
    aspect_ratio: row.aspect_ratio,
    lipsync_script: row.lipsync_script ?? "",
    persona_source,
    persona_id,
    headline_text: row.headline_text ?? "",
    headline_duration_seconds:
      typeof row.headline_duration_seconds === "number" &&
      Number.isFinite(row.headline_duration_seconds)
        ? row.headline_duration_seconds
        : 5,
    scene_image_id: row.scene_image_id ?? null,
    scene_image_url: row.scene_image_url ?? null,
    meta_destination_url: row.meta_destination_url ?? "",
    meta_primary_text: row.meta_primary_text ?? "",
    ad_format: row.ad_format,
    final_image_url: row.final_image_url ?? null,
    headline_overlay: row.headline_overlay ?? "",
  };
}

// Minimal CSV parser: RFC-4180-ish. Handles commas inside quoted strings
// and "" as an escaped quote inside a quoted field. No external dep.
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = "";
  let inQuotes = false;
  let i = 0;
  const src = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      i += 1;
      continue;
    }
    if (ch === ",") {
      cur.push(field);
      field = "";
      i += 1;
      continue;
    }
    if (ch === "\n") {
      cur.push(field);
      rows.push(cur);
      cur = [];
      field = "";
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  // Flush last field/row (if file doesn't end with newline).
  if (field.length > 0 || cur.length > 0) {
    cur.push(field);
    rows.push(cur);
  }
  // Drop fully-empty trailing rows.
  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function csvRowsToObjects(grid: string[][]): CsvRow[] {
  if (grid.length < 2) return [];
  const header = grid[0].map((h) => h.trim().toLowerCase());
  const idx = (key: string) => header.indexOf(key);
  const iExt = idx("external_ref");
  const iTitle = idx("title");
  const iBrief = idx("brief");
  const iCta = idx("cta_text");
  const iSpec = idx("creative_spec");
  const iAud = idx("target_audience");
  const iScript = idx("lipsync_script");

  const out: CsvRow[] = [];
  for (let r = 1; r < grid.length; r++) {
    const row = grid[r];
    const get = (i: number) => (i >= 0 ? (row[i] ?? "").trim() : "");
    const title = get(iTitle);
    const external_ref = get(iExt);
    // Require either external_ref or title (otherwise row is meaningless).
    if (!title && !external_ref) continue;
    out.push({
      external_ref: external_ref || `csv-${Date.now()}-${r}`,
      title: title || "(untitled)",
      brief: get(iBrief),
      cta_text: get(iCta),
      creative_spec: get(iSpec),
      target_audience: get(iAud),
      lipsync_script: get(iScript),
    });
  }
  return out;
}

// ---------- Launch dialog types ----------

const META_CTA_OPTIONS = [
  "LEARN_MORE",
  "SIGN_UP",
  "GET_STARTED",
  "DOWNLOAD",
  "APPLY_NOW",
  "SUBSCRIBE",
  "SHOP_NOW",
  "BOOK_TRAVEL",
  "CONTACT_US",
] as const;
type MetaCtaType = (typeof META_CTA_OPTIONS)[number];

interface AdSetOption {
  id: string;
  name: string;
  status?: string;
  campaign_name?: string | null;
}

interface LaunchFormFields {
  ad_set_id: string;
  destination_url: string;
  cta_type: MetaCtaType;
  ad_name_override: string;
  primary_text: string;
  headline: string;
  link_description: string;
}

const DEFAULT_DESTINATION_URL =
  "https://facefwd.ai/?utm_source=meta&utm_medium=paid&utm_campaign=admin-ads";

// Auto-correct a destination URL that has multiple literal `?` separators.
// Common typo: someone appends `?ad_id=5` to a URL that already has a query
// string, ending up with `?utm_x=y?ad_id=5`. Result: when Meta encodes that,
// the landing page receives the literal `utm_content=reveal_v1?ad_id=5` and
// the variant resolver fails. Splitting on `?` and joining the trailing
// segments with `&` rewrites the URL to the user's intent.
function normalizeDestinationUrl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  const [path, ...queryParts] = trimmed.split("?");
  if (queryParts.length === 0) return trimmed;
  return `${path}?${queryParts.join("&")}`;
}

const HEADLINE_MAX_CHARS = 40;
const PRIMARY_TEXT_RECOMMENDED_CHARS = 125;

function isMetaCta(v: string | null | undefined): v is MetaCtaType {
  if (!v) return false;
  return (META_CTA_OPTIONS as readonly string[]).includes(v);
}

function emptyLaunchFields(): LaunchFormFields {
  return {
    ad_set_id: "",
    destination_url: DEFAULT_DESTINATION_URL,
    cta_type: "LEARN_MORE",
    ad_name_override: "",
    primary_text: "",
    headline: "",
    link_description: "",
  };
}

function rowToLaunchFields(row: BacklogRow | null): LaunchFormFields {
  if (!row) return emptyLaunchFields();
  const ctaUpper = (row.cta_text ?? "").toUpperCase();
  const cta: MetaCtaType = isMetaCta(ctaUpper) ? ctaUpper : "LEARN_MORE";
  return {
    ad_set_id: "",
    destination_url: row.meta_destination_url ?? DEFAULT_DESTINATION_URL,
    cta_type: cta,
    ad_name_override: "",
    primary_text: row.meta_primary_text ?? "",
    headline: row.headline_text ?? "",
    link_description: row.meta_link_description ?? "",
  };
}

// ---------- Query hooks ----------

const QK = {
  planned: ["admin-ads-backlog", "planned"] as const,
  inProcess: ["admin-ads-backlog", "in-process"] as const,
  completed: ["admin-ads-backlog", "completed"] as const,
  variants: ["admin-ads-backlog", "proposed-variants"] as const,
  adSets: ["admin-ads-backlog", "ad-sets"] as const,
  availablePersonas: ["admin-ads-backlog", "available-personas"] as const,
  availableScenes: (ownerId: string | undefined, creatorAvatarId?: string) =>
    [
      "admin-ads-backlog",
      "available-scenes",
      ownerId ?? "all",
      creatorAvatarId ?? "any-avatar",
    ] as const,
};

// Types for the new pickers.
interface AvailablePersona {
  id: string;
  source: "twin" | "avatar";
  name: string;
  owner_user_id: string;
  owner_display_name: string;
  is_own: boolean;
  image_url: string | null;
}

interface AvailableSceneImage {
  id: string;
  user_id: string;
  image_url: string;
  prompt: string | null;
  aspect_ratio: string;
  created_at: string;
  owner_display_name: string;
}

function useAvailablePersonas(adminUserId: string | null) {
  return useQuery({
    queryKey: QK.availablePersonas,
    enabled: Boolean(adminUserId),
    queryFn: async (): Promise<AvailablePersona[]> => {
      if (!adminUserId) return [];

      // 1. Fetch the flat list of authorized users (admin-only SELECT RLS).
      const { data: authRows, error: authErr } = await supabase
        .from("admin_ads_authorized_users")
        .select("user_id, display_name");
      if (authErr) throw authErr;

      const authorizedMap = new Map<string, string>();
      for (const r of authRows ?? []) {
        const rec = r as { user_id?: string; display_name?: string | null };
        if (rec.user_id) {
          authorizedMap.set(rec.user_id, rec.display_name ?? "");
        }
      }

      // Collect the full set of user_ids whose personas we may use — admin
      // plus everyone in the allowlist.
      const userIds = new Set<string>([adminUserId]);
      for (const id of authorizedMap.keys()) userIds.add(id);
      const userIdList = Array.from(userIds);

      // 2. Parallel: fetch all ready twins + ready avatars owned by any
      // authorized user.
      const [twinRes, avatarRes] = await Promise.all([
        supabase
          .from("ai_twins")
          .select("id, user_id, name, avatar_url")
          .in("user_id", userIdList)
          .eq("status", "ready"),
        supabase
          .from("creator_avatars")
          .select("id, user_id, name, image_url")
          .in("user_id", userIdList)
          // voice_status (not status) — post-onboarding avatars are usable
          // for lipsync as soon as voice is trained; status tracks separate
          // image-training lifecycle that isn't required for lipsync.
          .eq("voice_status", "ready"),
      ]);
      if (twinRes.error) throw twinRes.error;
      if (avatarRes.error) throw avatarRes.error;

      const resolveOwnerDisplay = (userId: string): string => {
        if (userId === adminUserId) return "You";
        const mapped = authorizedMap.get(userId);
        if (mapped && mapped.length > 0) return mapped;
        return "Creator";
      };

      // 3. Merge into one list tagged with source.
      const personas: AvailablePersona[] = [];
      for (const r of twinRes.data ?? []) {
        const rec = r as {
          id: string;
          user_id: string;
          name: string | null;
          avatar_url: string | null;
        };
        personas.push({
          id: rec.id,
          source: "twin",
          name: rec.name ?? "(untitled)",
          owner_user_id: rec.user_id,
          owner_display_name: resolveOwnerDisplay(rec.user_id),
          is_own: rec.user_id === adminUserId,
          image_url: rec.avatar_url ?? null,
        });
      }
      for (const r of avatarRes.data ?? []) {
        const rec = r as {
          id: string;
          user_id: string;
          name: string | null;
          image_url: string | null;
        };
        personas.push({
          id: rec.id,
          source: "avatar",
          name: rec.name ?? "(untitled)",
          owner_user_id: rec.user_id,
          owner_display_name: resolveOwnerDisplay(rec.user_id),
          is_own: rec.user_id === adminUserId,
          image_url: rec.image_url ?? null,
        });
      }

      // 4. Sort: own first, then owner_display_name, then twins before
      // avatars (same owner), then alphabetically by name.
      personas.sort((a, b) => {
        if (a.is_own !== b.is_own) return a.is_own ? -1 : 1;
        const ownerCmp = a.owner_display_name.localeCompare(
          b.owner_display_name,
        );
        if (ownerCmp !== 0) return ownerCmp;
        if (a.source !== b.source) return a.source === "twin" ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
      return personas;
    },
    staleTime: 300_000,
  });
}

function useAvailableSceneImages(
  adminUserId: string | null,
  personaOwnerUserId?: string,
  creatorAvatarId?: string,
) {
  return useQuery({
    queryKey: QK.availableScenes(personaOwnerUserId, creatorAvatarId),
    // Runs whenever we have an admin — when `personaOwnerUserId` is omitted
    // the edge function returns scenes from every admin-authorized user,
    // which is how the picker's "All users" mode works. When
    // `creatorAvatarId` is set it takes priority and returns scenes
    // generated for that avatar across any allowed owner.
    enabled: Boolean(adminUserId),
    queryFn: async (): Promise<AvailableSceneImage[]> => {
      if (!adminUserId) return [];
      // Routed through admin-ads-list-scenes (service role) rather than a
      // direct PostgREST query. We were seeing the picker surface only a
      // handful of scenes for authorized users despite RLS allowing the
      // full set; sidestepping RLS here gives a predictable gallery and
      // keeps the auth gate centralised in the edge function's admin
      // allowlist.
      const { data, error } = await supabase.functions.invoke(
        "admin-ads-list-scenes",
        {
          body: {
            owner_user_id: personaOwnerUserId ?? null,
            creator_avatar_id: creatorAvatarId ?? null,
            limit: 500,
          },
        },
      );
      if (error) throw error;
      if (!data?.success) {
        throw new Error(data?.error ?? "admin_ads_list_scenes_failed");
      }
      const scenes = (data.scenes ?? []) as AvailableSceneImage[];
      return scenes;
    },
    staleTime: 60_000,
  });
}

function useBacklogPlanned() {
  return useQuery({
    queryKey: QK.planned,
    queryFn: async (): Promise<BacklogRow[]> => {
      // Include "failed" rows so a failed auto-scene-gen or lipsync attempt
      // doesn't strand a row in an invisible state. The card shows a red
      // "Failed" label + the generation_error so the admin can pick a scene
      // and retry Generate, or delete.
      const { data, error } = await supabase
        .from("ad_backlog")
        .select("*")
        .in("generation_status", ["planned", "failed"])
        .eq("status", "planned")
        .order("created_at", { ascending: false });
      if (error) throw error;
      return (data ?? []).map((r) => mapBacklogRow(r as Record<string, unknown>));
    },
    staleTime: 30_000,
  });
}

function useBacklogInProcess() {
  return useQuery({
    queryKey: QK.inProcess,
    queryFn: async (): Promise<BacklogRow[]> => {
      const { data, error } = await supabase
        .from("ad_backlog")
        .select("*")
        .in("generation_status", [
          "generating_scene",
          "generating_lipsync",
          "generating_subtitles",
        ])
        .order("updated_at", { ascending: false });
      if (error) throw error;
      return (data ?? []).map((r) => mapBacklogRow(r as Record<string, unknown>));
    },
    staleTime: 30_000,
  });
}

function useBacklogCompletedAndLive() {
  return useQuery({
    queryKey: QK.completed,
    queryFn: async (): Promise<BacklogRow[]> => {
      const { data, error } = await supabase
        .from("ad_backlog")
        .select("*")
        .or("generation_status.eq.completed,status.eq.live")
        .order("updated_at", { ascending: false });
      if (error) throw error;
      return (data ?? []).map((r) => mapBacklogRow(r as Record<string, unknown>));
    },
    staleTime: 30_000,
  });
}

function useProposedVariants() {
  return useQuery({
    queryKey: QK.variants,
    queryFn: async (): Promise<BacklogVariantProposal[]> => {
      const { data, error } = await supabase
        .from("ad_variant_proposals")
        .select(
          "id, parent_ad_id, generated_at, angle, proposed_hook, proposed_body, proposed_cta, rationale, used",
        )
        .eq("used", false)
        .order("generated_at", { ascending: false });
      if (error) throw error;

      const rows: BacklogVariantProposal[] = (data ?? []).map(
        (r: Record<string, unknown>) => ({
          id: Number(r.id ?? 0),
          parent_ad_id: String(r.parent_ad_id ?? ""),
          generated_at: String(r.generated_at ?? ""),
          angle: (r.angle as string) ?? null,
          proposed_hook: (r.proposed_hook as string) ?? null,
          proposed_body: (r.proposed_body as string) ?? null,
          proposed_cta: (r.proposed_cta as string) ?? null,
          rationale: (r.rationale as string) ?? null,
          used: Boolean(r.used ?? false),
          parent_ad_name: null,
        }),
      );

      // Best-effort enrich with ad names via ad_recommendations (which has
      // joined ad metadata in the same query as AdminAds). We fall back
      // gracefully to the raw ad_id if the lookup yields nothing.
      const parentIds = Array.from(new Set(rows.map((r) => r.parent_ad_id))).filter(
        Boolean,
      );
      if (parentIds.length > 0) {
        const { data: perfRows } = await supabase
          .from("ad_performance_signals")
          .select("ad_id, ad_name")
          .in("ad_id", parentIds);
        const nameMap = new Map<string, string>();
        for (const p of perfRows ?? []) {
          const rec = p as Record<string, unknown>;
          const id = String(rec.ad_id ?? "");
          const name = (rec.ad_name as string) ?? "";
          if (id && name) nameMap.set(id, name);
        }
        for (const r of rows) {
          r.parent_ad_name = nameMap.get(r.parent_ad_id) ?? null;
        }
      }

      return rows;
    },
    staleTime: 30_000,
  });
}

function useAdSetOptions() {
  return useQuery({
    queryKey: QK.adSets,
    queryFn: async (): Promise<AdSetOption[]> => {
      // Pulls live ad sets from Meta via admin-meta-list-ad-sets so
      // newly-created sets are immediately selectable. The previous
      // meta_insights_daily query only knew about ad sets with prior
      // performance data, forcing manual ID entry for fresh ones.
      const { data, error } = await supabase.functions.invoke("admin-meta-list-ad-sets", {
        body: {},
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error ?? "list_ad_sets_failed");
      const list = (data.ad_sets ?? []) as AdSetOption[];
      return list;
    },
    staleTime: 300_000, // 5min — ad sets don't change often
  });
}

// ---------- Sub-components ----------

function StageLabel({ stage }: { stage: GenerationStatus }) {
  const label =
    stage === "generating_scene"
      ? "Scene image generating…"
      : stage === "generating_lipsync"
        ? "Lipsync processing…"
        : stage === "generating_subtitles"
          ? "Subtitles rendering…"
          : stage === "failed"
            ? "Failed"
            : "";
  if (!label) return null;
  return (
    <div className="space-y-1">
      <div className="text-[11px] text-muted-foreground">{label}</div>
      <div className="h-1 w-full bg-muted rounded overflow-hidden">
        <div className="h-full w-1/3 bg-primary animate-pulse" />
      </div>
    </div>
  );
}

interface BacklogCardProps {
  row: BacklogRow;
  onEdit: (row: BacklogRow) => void;
  onDelete: (row: BacklogRow) => void;
  onGenerate: (row: BacklogRow) => void;
  onLaunch: (row: BacklogRow) => void;
  onPickScene: (row: BacklogRow) => void;
  onUploadImage?: (row: BacklogRow) => void;
  onGenerateStaticImage?: (row: BacklogRow) => void;
  // Expand the row's rendered final image / video into a lightbox.
  onExpandMedia: (url: string, kind: "image" | "video", title: string) => void;
  deleting: boolean;
  generating: boolean;
  uploadingImage?: boolean;
  generatingStaticImage?: boolean;
  variant: "planned" | "in-process" | "completed";
}

function BacklogCard({
  row,
  onEdit,
  onDelete,
  onGenerate,
  onLaunch,
  onPickScene,
  onUploadImage,
  onGenerateStaticImage,
  onExpandMedia,
  deleting,
  generating,
  uploadingImage = false,
  generatingStaticImage = false,
  variant,
}: BacklogCardProps) {
  const audPill = [row.aspect_ratio, row.target_audience].filter(Boolean).join(" · ");
  const isLive = row.status === "live";
  const isStatic = row.ad_format === "static_image";
  return (
    <div className="rounded-md border border-border bg-card p-3 space-y-2">
      <div className="flex items-start justify-between gap-2">
        <div
          className="text-sm font-medium text-foreground truncate"
          title={row.title}
        >
          {row.title || "(untitled)"}
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {isStatic && (
            <Badge className="bg-magenta/15 text-magenta border-magenta/30 border text-[10px]">
              Image
            </Badge>
          )}
          {isLive && variant === "completed" && (
            <Badge className="bg-green-500/15 text-green-400 border-green-500/30 border text-[10px]">
              Live
            </Badge>
          )}
        </div>
      </div>
      {!isStatic && row.lipsync_script && (
        <p
          className="text-[12px] text-muted-foreground line-clamp-2"
          title={row.lipsync_script}
        >
          {row.lipsync_script}
        </p>
      )}
      {isStatic && row.headline_overlay && (
        <p
          className="text-[12px] text-muted-foreground line-clamp-2 italic"
          title={row.headline_overlay}
        >
          "{row.headline_overlay}"
        </p>
      )}
      {audPill && (
        <div>
          <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-medium border bg-muted text-muted-foreground border-border">
            {audPill}
          </span>
        </div>
      )}

      {variant === "in-process" && (
        <StageLabel stage={row.generation_status} />
      )}

      {variant === "planned" && row.generation_status === "failed" && (
        <div className="inline-flex items-center gap-1.5 text-[11px] font-medium text-red-400">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-red-500" />
          Last generation failed — fix inputs and retry
        </div>
      )}

      {variant === "completed" && row.final_video_url && (
        <button
          type="button"
          onClick={() =>
            onExpandMedia(row.final_video_url!, "video", row.title)
          }
          title="Click to preview"
          className="flex items-center gap-2 text-xs text-muted-foreground bg-muted/40 hover:bg-muted/70 rounded px-2 py-1 transition-colors"
        >
          <Play className="h-3 w-3" />
          <span className="truncate">Video ready · click to preview</span>
        </button>
      )}

      {variant === "completed" && isStatic && row.final_image_url && (
        <button
          type="button"
          onClick={() =>
            onExpandMedia(row.final_image_url!, "image", row.title)
          }
          title="Click to preview full size"
          className="relative w-16 rounded overflow-hidden bg-muted border border-border group self-start"
          style={{ height: "80px" }}
        >
          <img
            src={row.final_image_url}
            alt=""
            className="w-full h-full object-cover"
          />
          <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center text-[9px] font-semibold text-white transition-opacity">
            Preview
          </div>
        </button>
      )}

      {row.generation_error && (
        <div className="text-[11px] text-red-400 truncate" title={row.generation_error}>
          {row.generation_error}
        </div>
      )}

      {/* Asset affordance — for video rows, the scene picker before Generate;
          for static rows, the generated/uploaded image preview. Hidden once
          the row enters the generation pipeline (video) or is launched (static). */}
      {variant === "planned" && !isStatic && (
        <div className="flex items-center gap-2 pt-1">
          {row.scene_image_url ? (
            <button
              type="button"
              onClick={() => onPickScene(row)}
              className="relative w-10 h-10 rounded overflow-hidden bg-muted border border-border group shrink-0"
              title="Change scene image"
            >
              <img
                src={row.scene_image_url}
                alt=""
                className="w-full h-full object-cover"
              />
              <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center text-[9px] font-semibold text-white transition-opacity">
                Change
              </div>
            </button>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="h-7 text-xs"
              onClick={() => onPickScene(row)}
              disabled={!row.twin_id && !row.avatar_id}
              title={
                !row.twin_id && !row.avatar_id
                  ? "Pick a twin or avatar first"
                  : "Pick a scene image"
              }
            >
              <ImageIcon className="h-3 w-3 mr-1" />
              Pick scene
            </Button>
          )}
          {!!row.avatar_id && !row.twin_id && !row.scene_image_url && (
            <span className="text-[10px] text-amber-400/80">
              Required for avatars
            </span>
          )}
        </div>
      )}

      {variant === "planned" && isStatic && (
        <div className="flex items-start gap-2 pt-1">
          {row.final_image_url ? (
            <button
              type="button"
              onClick={() =>
                onExpandMedia(row.final_image_url!, "image", row.title)
              }
              title="Click to preview full size"
              className="relative w-12 rounded overflow-hidden bg-muted border border-border shrink-0 group"
              style={{ height: "60px" }}
            >
              <img
                src={row.final_image_url}
                alt=""
                className="w-full h-full object-cover"
              />
              <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 flex items-center justify-center text-[9px] font-semibold text-white transition-opacity">
                Preview
              </div>
            </button>
          ) : (
            <div className="w-12 rounded border border-dashed border-border grid place-items-center text-muted-foreground shrink-0" style={{ height: "60px" }}>
              <ImageIcon className="h-3.5 w-3.5" />
            </div>
          )}
          <div className="flex flex-col gap-1.5 flex-1 min-w-0">
            {onGenerateStaticImage && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs justify-start"
                onClick={() => onGenerateStaticImage(row)}
                disabled={generatingStaticImage || isLive}
              >
                {generatingStaticImage ? (
                  <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3 mr-1" />
                )}
                {row.final_image_url ? "Regenerate AI" : "Generate with AI"}
              </Button>
            )}
            {onUploadImage && (
              <Button
                size="sm"
                variant="outline"
                className="h-7 text-xs justify-start"
                onClick={() => onUploadImage(row)}
                disabled={uploadingImage || isLive}
              >
                {uploadingImage ? (
                  <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                ) : (
                  <Upload className="h-3 w-3 mr-1" />
                )}
                Upload image
              </Button>
            )}
          </div>
        </div>
      )}

      <div className="flex items-center gap-1.5 pt-1 flex-wrap">
        {variant === "planned" && !isStatic && (
          (() => {
            const noPersona = !row.twin_id && !row.avatar_id;
            return (
              <Button
                size="sm"
                className="h-7 text-xs"
                onClick={() => onGenerate(row)}
                disabled={generating || noPersona}
                title={
                  noPersona ? "Pick a twin or avatar first" : undefined
                }
              >
                {generating && <Loader2 className="h-3 w-3 mr-1 animate-spin" />}
                Generate
              </Button>
            );
          })()
        )}
        {/* Launch button: video rows show only in 'completed' column; static
            rows can launch from 'planned' once final_image_url is set. */}
        {variant === "completed" && !isLive && (
          <Button size="sm" className="h-7 text-xs" onClick={() => onLaunch(row)}>
            Launch
          </Button>
        )}
        {variant === "planned" && isStatic && row.final_image_url && !isLive && (
          <Button size="sm" className="h-7 text-xs" onClick={() => onLaunch(row)}>
            Launch
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={() => onEdit(row)}
        >
          Edit
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs text-muted-foreground hover:text-red-400"
          onClick={() => onDelete(row)}
          disabled={deleting}
        >
          {deleting ? <Loader2 className="h-3 w-3 animate-spin" /> : "Delete"}
        </Button>
      </div>
    </div>
  );
}

interface ProposedCardProps {
  variant: BacklogVariantProposal;
  onAdd: (v: BacklogVariantProposal) => void;
  onDiscard: (v: BacklogVariantProposal) => void;
  busy: boolean;
}

function ProposedCard({ variant, onAdd, onDiscard, busy }: ProposedCardProps) {
  const parent = variant.parent_ad_name ?? variant.parent_ad_id;
  return (
    <div className="rounded-md border border-border bg-card p-3 space-y-2">
      <div
        className="text-[11px] text-muted-foreground truncate"
        title={parent}
      >
        {parent}
      </div>
      {variant.angle && (
        <Badge variant="secondary" className="text-[10px]">
          {variant.angle}
        </Badge>
      )}
      {variant.proposed_hook && (
        <div className="text-sm font-bold text-foreground line-clamp-2">
          {variant.proposed_hook}
        </div>
      )}
      {variant.proposed_body && (
        <p className="text-xs text-foreground/85 line-clamp-3">
          {variant.proposed_body}
        </p>
      )}
      {variant.rationale && (
        <p className="text-[11px] text-muted-foreground italic line-clamp-2">
          {variant.rationale}
        </p>
      )}
      <div className="flex items-center gap-1.5 pt-1">
        <Button
          size="sm"
          className="h-7 text-xs"
          onClick={() => onAdd(variant)}
          disabled={busy}
        >
          Add to backlog
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 text-xs"
          onClick={() => onDiscard(variant)}
          disabled={busy}
        >
          Discard
        </Button>
      </div>
    </div>
  );
}

// Renders the editable backlog form fields + the scene-image picker sub-dialog.
// Shared between the modal EditDialog and the inline row editor in the table so
// both surfaces stay in lockstep — add a field here and both get it.
interface BacklogFormFieldsEditorProps {
  fields: BacklogFormFields;
  onChange: React.Dispatch<React.SetStateAction<BacklogFormFields>>;
  availablePersonas: AvailablePersona[];
  personasLoading: boolean;
}

function BacklogFormFieldsEditor({
  fields,
  onChange,
  availablePersonas,
  personasLoading,
}: BacklogFormFieldsEditorProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const { user } = useAuth();
  const { toast } = useToast();

  const selectedPersona = useMemo(
    () =>
      availablePersonas.find(
        (p) =>
          p.id === fields.persona_id &&
          p.source === fields.persona_source,
      ) ?? null,
    [availablePersonas, fields.persona_id, fields.persona_source],
  );
  const personaOwnerUserId = selectedPersona?.owner_user_id;
  const hasPersonas = availablePersonas.length > 0;
  const twinCount = availablePersonas.filter(
    (p) => p.source === "twin",
  ).length;
  const avatarCount = availablePersonas.filter(
    (p) => p.source === "avatar",
  ).length;
  const selectValue =
    fields.persona_source && fields.persona_id
      ? `${fields.persona_source}:${fields.persona_id}`
      : undefined;

  const isStatic = fields.ad_format === "static_image";

  // Generate a scene image from the row's creative_spec WITHOUT firing the
  // video generate. Updates form state only — admin clicks Save to persist
  // on the row. Same edge function the row-level handleGenerate uses for
  // the chained scene+video flow, just without the chain. Re-add of the
  // PR #34 button that got reverted during the #310 debug (root cause was
  // unrelated — AutopilotV2Page useEffect-after-conditional-return, fixed
  // in PR #40).
  const generateSceneOnly = useMutation({
    mutationFn: async () => {
      if (!user?.id) throw new Error("Not signed in");
      if (!selectedPersona) throw new Error("Pick a persona first");
      if (selectedPersona.source !== "avatar") {
        throw new Error("Scene generation here only supports avatar-based rows");
      }
      if (!selectedPersona.image_url) {
        throw new Error("Avatar has no reference image to seed from");
      }
      const spec = fields.creative_spec.trim();
      if (!spec) throw new Error("Add a creative spec first");

      const { data, error } = await supabase.functions.invoke(
        "generate-scene-image",
        {
          body: {
            prompt: spec,
            userId: user.id,
            aspectRatio: fields.aspect_ratio,
            referenceMode: "avatar",
            // In avatar mode the edge function reads twinId as creator_avatars.id
            // and stamps creator_avatar_id on the resulting scene_images row.
            twinId: selectedPersona.id,
            avatarName: selectedPersona.name,
            referenceImages: [selectedPersona.image_url],
            batchCount: 1,
            // Keep the scene under the admin's user_id instead of the
            // avatar owner's. AdminAds references scene_image_id directly
            // on the ad_backlog row, so the autopilot-sharing override
            // would just bury the scene in the spokesperson's library.
            keepCallerOwnership: true,
          },
        },
      );
      if (error) throw error;
      if (data?.success === false) {
        throw new Error(data.error ?? "scene_generation_failed");
      }
      const first = Array.isArray(data?.sceneImages) ? data.sceneImages[0] : null;
      const sceneId: string | undefined = first?.id;
      let sceneUrl: string | undefined = first?.image_url;
      if (!sceneId || !sceneUrl) {
        const failedCount = Number(data?.failedCount ?? 0);
        const reasons = data?.failureReasons ?? {};
        const reasonSummary = Object.keys(reasons).length
          ? Object.entries(reasons).map(([k, v]) => `${k}: ${v}`).join(", ")
          : "unknown";
        throw new Error(
          failedCount > 0
            ? `Generator returned no image (failed: ${reasonSummary})`
            : "Generator returned no image",
        );
      }

      // generate-scene-image returns the row immediately. For the WaveSpeed/Fal
      // fallback path (fires when Google direct hangs — see 2026-05-21 outage),
      // image_url is a provider placeholder like `https://wavespeed.ai/request/<id>`
      // and the real bucket URL only lands ~30-60s later when the background
      // poller in the edge function finishes upload. Without this loop the form
      // would store the placeholder URL forever and render a broken image (the
      // "question mark" the user sees post-fix). Poll the row until we see a
      // real storage URL or hit the cap.
      const isPlaceholder = (u: string) =>
        u.startsWith("https://wavespeed.ai/request/") ||
        u.startsWith("https://fal.run/request/") ||
        u.startsWith("google-direct://");

      if (isPlaceholder(sceneUrl)) {
        const POLL_TIMEOUT_MS = 90_000;
        const POLL_INTERVAL_MS = 3_000;
        const started = Date.now();
        while (Date.now() - started < POLL_TIMEOUT_MS) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
          const { data: row } = await supabase
            .from("scene_images")
            .select("image_url, status, error_message")
            .eq("id", sceneId)
            .maybeSingle();
          if (!row) continue;
          if (row.status === "failed") {
            throw new Error(row.error_message || "Scene generation failed during upload");
          }
          if (row.image_url && !isPlaceholder(row.image_url)) {
            sceneUrl = row.image_url;
            break;
          }
        }
        if (isPlaceholder(sceneUrl)) {
          throw new Error("Scene generation timed out (upload didn't complete in 90s)");
        }
      }

      return { scene_image_id: sceneId, scene_image_url: sceneUrl };
    },
    onSuccess: (result) => {
      onChange((f) => ({
        ...f,
        scene_image_id: result.scene_image_id,
        scene_image_url: result.scene_image_url,
      }));
      toast({
        title: "Scene image generated",
        description: "Loaded into the form. Click Save to persist on the row.",
      });
    },
    onError: (err: unknown) => {
      toast({
        title: "Scene generation failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const canGenerateScene =
    !isStatic &&
    selectedPersona?.source === "avatar" &&
    !!selectedPersona.image_url &&
    fields.creative_spec.trim().length > 0;

  const generateSceneDisabledReason = !selectedPersona
    ? "Pick a persona first"
    : selectedPersona.source !== "avatar"
      ? "Generate works on avatar-based rows. Use the picker for twin rows."
      : !selectedPersona.image_url
        ? "Avatar has no reference image"
        : fields.creative_spec.trim().length === 0
          ? "Add a creative spec first"
          : undefined;

  return (
    <>
      <div className="space-y-3">
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Title <span className="text-red-400">*</span>
          </label>
          <Input
            value={fields.title}
            onChange={(e) =>
              onChange((f) => ({ ...f, title: e.target.value }))
            }
            placeholder="Ad title"
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              Format
            </label>
            <Select
              value={fields.ad_format}
              onValueChange={(v) =>
                onChange((f) => ({
                  ...f,
                  ad_format: v === "static_image" ? "static_image" : "video",
                }))
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="video">Video</SelectItem>
                <SelectItem value="static_image">Static image</SelectItem>
              </SelectContent>
            </Select>
            <div className="text-[11px] text-muted-foreground">
              {isStatic
                ? "Skips video pipeline. Upload or AI-generate an image."
                : "Runs scene → lipsync → subtitles."}
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">CTA</label>
            <Input
              value={fields.cta_text}
              onChange={(e) =>
                onChange((f) => ({ ...f, cta_text: e.target.value }))
              }
            />
          </div>
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Audience
          </label>
          <Input
            value={fields.target_audience}
            onChange={(e) =>
              onChange((f) => ({ ...f, target_audience: e.target.value }))
            }
          />
        </div>
        <div className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <label className="text-xs font-medium text-foreground">
              {isStatic ? "Image prompt" : "Creative spec"}
              {isStatic && (
                <span className="ml-1 text-muted-foreground/70 font-normal">
                  (Gemini text-to-image — leave blank to use the ICP default)
                </span>
              )}
            </label>
            {!isStatic && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-7 text-xs shrink-0"
                onClick={() => generateSceneOnly.mutate()}
                disabled={!canGenerateScene || generateSceneOnly.isPending}
                title={generateSceneDisabledReason}
              >
                {generateSceneOnly.isPending ? (
                  <Loader2 className="h-3 w-3 mr-1 animate-spin" />
                ) : (
                  <Sparkles className="h-3 w-3 mr-1" />
                )}
                {fields.scene_image_url ? "Regenerate image" : "Generate image"}
              </Button>
            )}
          </div>
          <Textarea
            rows={isStatic ? 5 : 3}
            value={fields.creative_spec}
            onChange={(e) =>
              onChange((f) => ({ ...f, creative_spec: e.target.value }))
            }
            placeholder={
              isStatic
                ? "e.g. Photorealistic mockup of an iPhone showing a LinkedIn convo with a video reply… 4:5 aspect."
                : ""
            }
          />
          {!isStatic && fields.scene_image_url && (
            <div className="flex items-start gap-3 pt-2">
              <img
                src={fields.scene_image_url}
                alt="Generated scene"
                className="h-24 w-24 rounded-md object-cover border border-border shrink-0"
              />
              <div className="text-[11px] text-muted-foreground space-y-1">
                <div className="font-medium text-foreground">Scene image ready</div>
                <div>Click Save to persist on the row. The row-level Generate button then skips scene gen and goes straight to video.</div>
              </div>
            </div>
          )}
          {!isStatic && !fields.scene_image_url && generateSceneDisabledReason && !generateSceneOnly.isPending && (
            <div className="text-[11px] text-muted-foreground">
              {generateSceneDisabledReason} to generate a scene image.
            </div>
          )}
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Destination URL
            <span className="ml-1 text-muted-foreground/70 font-normal">
              (landing page — include <code className="text-[10px]">?ad_id=&lt;id&gt;&amp;utm_*</code>)
            </span>
          </label>
          <Input
            placeholder="https://facefwd.ai/for/executive-coaches?ad_id=15&utm_source=meta&utm_medium=paid&utm_content=demo_reveal_v1"
            value={fields.meta_destination_url}
            onChange={(e) =>
              onChange((f) => ({ ...f, meta_destination_url: e.target.value }))
            }
          />
        </div>
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Primary text
            <span className="ml-1 text-muted-foreground/70 font-normal">
              (Meta feed caption above the video)
            </span>
          </label>
          <Textarea
            rows={3}
            value={fields.meta_primary_text}
            onChange={(e) =>
              onChange((f) => ({ ...f, meta_primary_text: e.target.value }))
            }
            placeholder="Caption shown above the video in the Meta feed. Front-load the hook — only ~125 chars are visible before 'See more'."
          />
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              Aspect ratio
            </label>
            <Select
              value={fields.aspect_ratio}
              onValueChange={(v) =>
                onChange((f) => ({
                  ...f,
                  aspect_ratio: coerceAspect(v),
                }))
              }
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="9:16">9:16 (Reels / Stories)</SelectItem>
                <SelectItem value="4:5">4:5 (Meta feed)</SelectItem>
                <SelectItem value="1:1">1:1 (Square)</SelectItem>
                <SelectItem value="4:3">4:3</SelectItem>
                <SelectItem value="16:9">16:9</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              Persona
              {isStatic && (
                <span className="ml-1 text-muted-foreground/70 font-normal">
                  (not used for static images)
                </span>
              )}
            </label>
            {personasLoading ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground h-10 px-3 rounded-md border border-border bg-background">
                <Loader2 className="h-3 w-3 animate-spin" /> Loading
                personas…
              </div>
            ) : hasPersonas ? (
              <>
                <Select
                  value={selectValue}
                  onValueChange={(v) => {
                    const sepIdx = v.indexOf(":");
                    if (sepIdx <= 0) return;
                    const src = v.slice(0, sepIdx);
                    const id = v.slice(sepIdx + 1);
                    if (src !== "twin" && src !== "avatar") return;
                    // Don't wipe the scene when swapping persona. Previously
                    // this handler cleared scene_image_id/url on every persona
                    // change on the theory that a new persona might need a
                    // different scene; in practice that silently deleted
                    // work the admin had already done when they tried to
                    // pick an avatar on an existing row. If the scene turns
                    // out to be a mismatch for the new persona, the admin
                    // can re-pick it explicitly via the scene picker modal.
                    onChange((f) => ({
                      ...f,
                      persona_source: src,
                      persona_id: id,
                    }));
                  }}
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select a persona" />
                  </SelectTrigger>
                  <SelectContent>
                    {availablePersonas.map((p) => (
                      <SelectItem
                        key={`${p.source}:${p.id}`}
                        value={`${p.source}:${p.id}`}
                      >
                        {p.name} — {p.owner_display_name} ·{" "}
                        {p.source === "twin" ? "Twin" : "Avatar"}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="text-[11px] text-muted-foreground">
                  {twinCount} twins · {avatarCount} avatars available
                </div>
              </>
            ) : (
              <>
                <Input
                  value={
                    fields.persona_source === "twin"
                      ? fields.persona_id ?? ""
                      : ""
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    // Keep scene_image_id/url intact when swapping persona.
                    // Admin can re-pick if needed (see Select handler above).
                    onChange((f) => ({
                      ...f,
                      persona_source: v ? "twin" : null,
                      persona_id: v || null,
                    }));
                  }}
                  placeholder="twin uuid"
                />
                <Input
                  value={
                    fields.persona_source === "avatar"
                      ? fields.persona_id ?? ""
                      : ""
                  }
                  onChange={(e) => {
                    const v = e.target.value;
                    onChange((f) => ({
                      ...f,
                      persona_source: v ? "avatar" : null,
                      persona_id: v || null,
                    }));
                  }}
                  placeholder="avatar uuid"
                />
                <div className="text-[11px] text-muted-foreground">
                  No twins or avatars authorized yet.
                </div>
              </>
            )}
          </div>
        </div>

        {isStatic && (
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              Final image
              <span className="ml-1 text-muted-foreground/70 font-normal">
                (the launchable static creative)
              </span>
            </label>
            <div className="flex items-start gap-3">
              {fields.final_image_url ? (
                <img
                  src={fields.final_image_url}
                  alt="Final static creative"
                  className="h-24 w-24 rounded-md object-cover border border-border shrink-0"
                />
              ) : (
                <div className="h-24 w-24 rounded-md border border-dashed border-border grid place-items-center text-muted-foreground shrink-0">
                  <ImageIcon className="h-5 w-5" />
                </div>
              )}
              <div className="flex-1 space-y-1">
                <Input
                  placeholder="https://… (paste a public URL or use Generate / Upload from the backlog row)"
                  value={fields.final_image_url ?? ""}
                  onChange={(e) =>
                    onChange((f) => ({ ...f, final_image_url: e.target.value || null }))
                  }
                />
                {fields.final_image_url && (
                  <button
                    type="button"
                    className="text-[11px] text-muted-foreground hover:text-red-400 underline block"
                    onClick={() => onChange((f) => ({ ...f, final_image_url: null }))}
                  >
                    Clear
                  </button>
                )}
                <div className="text-[11px] text-muted-foreground">
                  Use the Sparkles button on the backlog row to generate via Gemini, or the Upload button to drop in a Figma export.
                </div>
              </div>
            </div>
          </div>
        )}

        {!isStatic && (
        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Scene image (optional)
          </label>
          <div className="flex items-start gap-3">
            {fields.scene_image_url && (
              <img
                src={fields.scene_image_url}
                alt="Selected scene"
                className="h-16 w-16 rounded-md object-cover border border-border shrink-0"
              />
            )}
            <div className="flex-1 space-y-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => setPickerOpen(true)}
                disabled={!personaOwnerUserId}
              >
                {fields.scene_image_url
                  ? "Change scene image"
                  : "Pick from scene images"}
              </Button>
              {!personaOwnerUserId && (
                <div className="text-[11px] text-muted-foreground">
                  Select a persona first to pick a scene image.
                </div>
              )}
              {fields.scene_image_url && (
                <button
                  type="button"
                  className="text-[11px] text-muted-foreground hover:text-red-400 underline block"
                  onClick={() =>
                    onChange((f) => ({
                      ...f,
                      scene_image_id: null,
                      scene_image_url: null,
                    }))
                  }
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>
        )}

        <div className="space-y-1">
          <label className="text-xs font-medium text-foreground">
            Headline
            <span className="ml-1 text-muted-foreground/70 font-normal">
              ({isStatic ? "Meta headline field, ≤40 chars" : "upper-third overlay"})
            </span>
          </label>
          <Textarea
            rows={2}
            value={fields.headline_text}
            maxLength={120}
            placeholder={
              isStatic
                ? "Headline shown beneath the image in Meta's feed."
                : "Optional. Shown over the top third for the first 5 seconds."
            }
            onChange={(e) =>
              onChange((f) => ({ ...f, headline_text: e.target.value }))
            }
          />
        </div>

        {isStatic && (
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">
              In-image overlay text
              <span className="ml-1 text-muted-foreground/70 font-normal">
                (reference — burned into the base image during production)
              </span>
            </label>
            <Textarea
              rows={2}
              value={fields.headline_overlay}
              maxLength={120}
              placeholder="What the image itself says, e.g. '4 Listing Reels A Week. 0 Filmed.'"
              onChange={(e) =>
                onChange((f) => ({ ...f, headline_overlay: e.target.value }))
              }
            />
          </div>
        )}

        {!isStatic && (
          <>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Headline duration (seconds)
              </label>
              <Input
                type="number"
                min={1}
                max={15}
                step={0.5}
                value={fields.headline_duration_seconds}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  onChange((f) => ({
                    ...f,
                    headline_duration_seconds: Number.isFinite(n) ? n : 5,
                  }));
                }}
              />
            </div>

            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Lipsync script
              </label>
              <Textarea
                rows={4}
                value={fields.lipsync_script}
                onChange={(e) =>
                  onChange((f) => ({ ...f, lipsync_script: e.target.value }))
                }
                placeholder="Script the twin will speak"
              />
            </div>
          </>
        )}
      </div>

      <SceneImagePickerDialog
        open={pickerOpen}
        ownerUserId={personaOwnerUserId}
        creatorAvatarId={
          selectedPersona?.source === "avatar" ? selectedPersona.id : undefined
        }
        creatorAvatarName={
          selectedPersona?.source === "avatar" ? selectedPersona.name : undefined
        }
        personas={availablePersonas}
        onOpenChange={setPickerOpen}
        onPick={({ id, url }) =>
          onChange((f) => ({ ...f, scene_image_id: id, scene_image_url: url }))
        }
      />
    </>
  );
}

// Inline row editor used by BacklogTable to edit an existing row without
// opening the modal. Reuses BacklogFormFieldsEditor so both surfaces stay in
// lockstep.
interface InlineRowEditorProps {
  row: BacklogRow;
  availablePersonas: AvailablePersona[];
  personasLoading: boolean;
  onSave: (fields: BacklogFormFields, editingId: number) => void;
  onCancel: () => void;
  saving: boolean;
}

function InlineRowEditor({
  row,
  availablePersonas,
  personasLoading,
  onSave,
  onCancel,
  saving,
}: InlineRowEditorProps) {
  const [fields, setFields] = useState<BacklogFormFields>(() =>
    rowToFormFields(row),
  );

  // If the caller swaps the row (different id) while this editor is mounted,
  // reset local draft state to the new row's fields.
  useEffect(() => {
    setFields(rowToFormFields(row));
  }, [row.id]);

  const disabled = saving || fields.title.trim().length === 0;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="text-xs text-muted-foreground">
          Editing row #{row.id}
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            onClick={onCancel}
            disabled={saving}
          >
            Cancel
          </Button>
          <Button
            size="sm"
            onClick={() => onSave(fields, row.id)}
            disabled={disabled}
          >
            {saving && <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />}
            Save
          </Button>
        </div>
      </div>
      <BacklogFormFieldsEditor
        fields={fields}
        onChange={setFields}
        availablePersonas={availablePersonas}
        personasLoading={personasLoading}
      />
    </div>
  );
}

interface EditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initial: BacklogFormFields;
  editingId: number | null;
  onSave: (fields: BacklogFormFields, editingId: number | null) => void;
  saving: boolean;
  availablePersonas: AvailablePersona[];
  personasLoading: boolean;
  // Variations mode (only relevant when editingId is null — i.e. creating
  // a new ad). The mode toggle is hidden when editing an existing row.
  allAds: BacklogRow[];
  onGenerateVariations: (sourceId: number, count: number) => void;
  generatingVariations: boolean;
}

function EditDialog({
  open,
  onOpenChange,
  initial,
  editingId,
  onSave,
  saving,
  availablePersonas,
  personasLoading,
  allAds,
  onGenerateVariations,
  generatingVariations,
}: EditDialogProps) {
  const [fields, setFields] = useState<BacklogFormFields>(initial);
  // Mode is only meaningful for new ads. When editing, force "blank"
  // (the existing form) so the toggle stays hidden.
  const [mode, setMode] = useState<"blank" | "variations">("blank");
  const [varSourceId, setVarSourceId] = useState<string>("");
  const [varCount, setVarCount] = useState<number>(3);

  useEffect(() => {
    if (open) {
      setFields(initial);
      setMode("blank");
      setVarSourceId("");
      setVarCount(3);
    }
  }, [open, initial]);

  const isNewMode = editingId === null;
  const blankDisabled = saving || fields.title.trim().length === 0;
  const varDisabled =
    generatingVariations ||
    !varSourceId ||
    !Number.isFinite(varCount) ||
    varCount < 1 ||
    varCount > 10;

  const handleGenerateVariations = () => {
    const id = Number(varSourceId);
    if (!Number.isFinite(id)) return;
    onGenerateVariations(id, varCount);
  };

  // Sort the picker list newest-first so recent / proven ads are at top.
  const sortedAds = useMemo(() => {
    return [...allAds].sort((a, b) => {
      const ta = a.created_at ? Date.parse(a.created_at) : 0;
      const tb = b.created_at ? Date.parse(b.created_at) : 0;
      return tb - ta;
    });
  }, [allAds]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* !flex overrides DialogContent's base `grid` so the scrolling
          child below actually flex-grows into the remaining space. */}
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden !flex flex-col">
        <DialogHeader>
          <DialogTitle>{editingId ? "Edit ad" : "New ad"}</DialogTitle>
          <DialogDescription>
            {isNewMode
              ? "Build from scratch, or generate variations of an existing ad — Claude rewrites the hook, headline, and copy while keeping the same angle, ICP, and format."
              : "Configure the copy, audience, and script. Save to queue — click Generate on the backlog card to render the video."}
          </DialogDescription>
        </DialogHeader>

        {isNewMode ? (
          <Tabs
            value={mode}
            onValueChange={(v) => setMode(v as "blank" | "variations")}
            className="flex-1 min-h-0 flex flex-col"
          >
            <TabsList className="self-start">
              <TabsTrigger value="blank">Build new ad</TabsTrigger>
              <TabsTrigger value="variations">
                <Sparkles className="h-3.5 w-3.5 mr-1.5" />
                Generate variations
              </TabsTrigger>
            </TabsList>
            <TabsContent
              value="blank"
              className="flex-1 min-h-0 overflow-y-auto pr-4 mt-3"
            >
              <BacklogFormFieldsEditor
                fields={fields}
                onChange={setFields}
                availablePersonas={availablePersonas}
                personasLoading={personasLoading}
              />
            </TabsContent>
            <TabsContent
              value="variations"
              className="flex-1 min-h-0 overflow-y-auto pr-4 mt-3 space-y-4"
            >
              <VariationsModeBody
                ads={sortedAds}
                sourceId={varSourceId}
                onSourceIdChange={setVarSourceId}
                count={varCount}
                onCountChange={setVarCount}
              />
            </TabsContent>
          </Tabs>
        ) : (
          <div className="flex-1 min-h-0 overflow-y-auto pr-4">
            <BacklogFormFieldsEditor
              fields={fields}
              onChange={setFields}
              availablePersonas={availablePersonas}
              personasLoading={personasLoading}
            />
          </div>
        )}

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={saving || generatingVariations}
          >
            Cancel
          </Button>
          {isNewMode && mode === "variations" ? (
            <Button onClick={handleGenerateVariations} disabled={varDisabled}>
              {generatingVariations && (
                <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />
              )}
              Generate {varCount} variation{varCount === 1 ? "" : "s"}
            </Button>
          ) : (
            <Button
              onClick={() => onSave(fields, editingId)}
              disabled={blankDisabled}
            >
              {saving && <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />}
              Save
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface VariationsModeBodyProps {
  ads: BacklogRow[];
  sourceId: string;
  onSourceIdChange: (id: string) => void;
  count: number;
  onCountChange: (n: number) => void;
}

function VariationsModeBody({
  ads,
  sourceId,
  onSourceIdChange,
  count,
  onCountChange,
}: VariationsModeBodyProps) {
  const selected = useMemo(
    () => ads.find((a) => String(a.id) === sourceId) ?? null,
    [ads, sourceId],
  );

  return (
    <div className="space-y-5">
      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground">
          Source ad
        </label>
        <Select value={sourceId} onValueChange={onSourceIdChange}>
          <SelectTrigger>
            <SelectValue placeholder="Pick a proven ad to vary…" />
          </SelectTrigger>
          <SelectContent className="max-h-72">
            {ads.length === 0 && (
              <div className="px-2 py-3 text-xs text-muted-foreground">
                No ads in the backlog yet.
              </div>
            )}
            {ads.map((a) => (
              <SelectItem key={a.id} value={String(a.id)}>
                <span className="flex items-center gap-2">
                  <Badge
                    variant="outline"
                    className="text-[10px] px-1.5 py-0 h-4"
                  >
                    {a.ad_format === "static_image" ? "IMG" : "VID"}
                  </Badge>
                  <span className="truncate">{a.title}</span>
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {selected && (
          <div className="text-xs text-muted-foreground space-y-1 rounded-md border bg-muted/30 p-3">
            <div>
              <span className="font-medium text-foreground">Format:</span>{" "}
              {selected.ad_format === "static_image"
                ? `Static image${selected.template_kind ? ` (${selected.template_kind})` : " (Gemini)"}`
                : "Video"}
            </div>
            {selected.target_audience && (
              <div>
                <span className="font-medium text-foreground">
                  Target audience:
                </span>{" "}
                {selected.target_audience}
              </div>
            )}
            {selected.brief && (
              <div className="line-clamp-2">
                <span className="font-medium text-foreground">Angle:</span>{" "}
                {selected.brief}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="space-y-2">
        <label className="text-xs font-medium text-muted-foreground">
          How many variations?
        </label>
        <Input
          type="number"
          min={1}
          max={10}
          value={count}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (Number.isFinite(n)) onCountChange(Math.max(1, Math.min(10, n)));
          }}
          className="w-24"
        />
        <p className="text-xs text-muted-foreground">
          Each variation lands as a new planned row with{" "}
          <code className="text-[11px]">source = variant</code>. Persona, scene
          image, and aspect ratio carry over from the source — Claude only
          rewrites the copy.
        </p>
      </div>
    </div>
  );
}


interface SceneImagePickerDialogProps {
  open: boolean;
  // The row's persona owner, if known. Used as the default filter but the
  // admin can switch to any other authorized user or "All users" from the
  // in-dialog dropdown.
  ownerUserId?: string;
  // When set, picker filters scenes by creator_avatar_id (regardless of
  // owner). Used for avatar-based rows so admin-generated scenes
  // (keepCallerOwnership=true, owned by the admin but stamped with this
  // avatar's id) show up alongside scenes generated under the avatar
  // owner's account. The owner dropdown is hidden in this mode since
  // we're already scoping to a single avatar.
  creatorAvatarId?: string;
  // Display name of the avatar being filtered (shown in the dialog header
  // when creatorAvatarId is active).
  creatorAvatarName?: string;
  // Source of truth for the owner filter options. We reuse this list (already
  // fetched at the page level) instead of a separate authorized_users query
  // so there's no extra round-trip when the picker opens.
  personas: AvailablePersona[];
  onPick: (args: { id: string; url: string; ownerUserId: string }) => void;
  onOpenChange: (v: boolean) => void;
}

const SCENE_PICKER_ALL = "__all__";

function SceneImagePickerDialog({
  open,
  ownerUserId,
  creatorAvatarId,
  creatorAvatarName,
  personas,
  onPick,
  onOpenChange,
}: SceneImagePickerDialogProps) {
  const { user } = useAuth();
  const adminUserId = user?.id ?? null;

  // Unique list of owner options derived from availablePersonas. Same owner
  // may appear in both twins and avatars — dedupe by owner_user_id. Keep the
  // display name from the first match (they're consistent for the same user).
  const ownerOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const p of personas) {
      if (!seen.has(p.owner_user_id)) {
        seen.set(p.owner_user_id, p.owner_display_name);
      }
    }
    return Array.from(seen.entries()).map(([id, name]) => ({ id, name }));
  }, [personas]);

  // Selected owner for the filter. Defaults to the row's persona owner when
  // that's known AND in the allowlist; falls back to "All users" otherwise.
  // Re-syncs when the dialog opens for a new row.
  const [selectedOwner, setSelectedOwner] = useState<string>(SCENE_PICKER_ALL);
  useEffect(() => {
    if (!open) return;
    if (ownerUserId && ownerOptions.some((o) => o.id === ownerUserId)) {
      setSelectedOwner(ownerUserId);
    } else {
      setSelectedOwner(SCENE_PICKER_ALL);
    }
  }, [open, ownerUserId, ownerOptions]);

  const effectiveFilterOwner =
    selectedOwner === SCENE_PICKER_ALL ? undefined : selectedOwner;

  // Avatar filter takes priority. When active, owner filter is ignored
  // (we want every scene generated for this avatar across any owner).
  const effectiveFilterAvatar = creatorAvatarId;

  const scenesQ = useAvailableSceneImages(
    adminUserId,
    open && !effectiveFilterAvatar ? effectiveFilterOwner : undefined,
    open ? effectiveFilterAvatar : undefined,
  );
  const scenes = scenesQ.data ?? [];

  const selectedOwnerName = useMemo(() => {
    if (selectedOwner === SCENE_PICKER_ALL) return "All users";
    return ownerOptions.find((o) => o.id === selectedOwner)?.name ?? "Selected user";
  }, [selectedOwner, ownerOptions]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* !flex beats DialogContent's base `grid` class (Tailwind alphabetical
          order otherwise lets `grid` win) so the scrolling div below can
          flex-grow into the remaining space and actually scroll. Without
          this the dialog rendered as a 4-row auto-sized grid, the scene
          list grew to its natural height, overflow-hidden clipped it, and
          only the first ~6 rows were visible with no scrollbar. */}
      <DialogContent className="max-w-3xl max-h-[85vh] overflow-hidden !flex flex-col">
        <DialogHeader>
          <DialogTitle>Pick a scene image</DialogTitle>
          <DialogDescription>
            Browse scene images across every admin-authorized user, or narrow
            to a single owner.
          </DialogDescription>
        </DialogHeader>

        {/* Filter row. When avatar filter is active, swap the owner
            dropdown for a static "Scenes for <Avatar>" badge — every
            scene shown is already scoped to that avatar regardless of
            who owns the underlying row. */}
        <div className="flex items-center gap-2 pb-3">
          {effectiveFilterAvatar ? (
            <div className="text-xs text-muted-foreground flex items-center gap-2">
              <span>Scenes for</span>
              <span className="px-2 py-0.5 rounded bg-muted text-foreground font-medium">
                {creatorAvatarName ?? "this avatar"}
              </span>
            </div>
          ) : (
            <>
              <label className="text-xs font-medium text-muted-foreground">
                Show scenes from
              </label>
              <Select
                value={selectedOwner}
                onValueChange={setSelectedOwner}
              >
                <SelectTrigger className="h-8 w-64 text-xs">
                  <SelectValue placeholder="All users" />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={SCENE_PICKER_ALL}>All users</SelectItem>
                  {ownerOptions.map((o) => (
                    <SelectItem key={o.id} value={o.id}>
                      {o.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          )}
          {scenesQ.isFetching && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          )}
          <span className="ml-auto text-[11px] text-muted-foreground">
            {scenes.length} scene{scenes.length === 1 ? "" : "s"}
          </span>
        </div>

        {/* Plain scrolling div rather than Radix ScrollArea: inside a flex
            column, Radix's Viewport h-full resolves to auto in Chromium and
            the viewport grows to fit content instead of clipping, so the
            picker surfaced only the top ~6 scenes with no scrollbar. */}
        <div className="flex-1 min-h-0 overflow-y-auto pr-4">
          {scenesQ.isLoading ? (
            <div className="flex items-center justify-center py-10">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : scenes.length === 0 ? (
            <div className="text-xs text-muted-foreground p-3 italic">
              {effectiveFilterAvatar
                ? `No scene images yet for ${creatorAvatarName ?? "this avatar"}. Use the Generate image button on the row's edit form to create one.`
                : `No scene images found for ${selectedOwnerName}.`}
            </div>
          ) : (
            <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
              {scenes.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => {
                    onPick({
                      id: s.id,
                      url: s.image_url,
                      ownerUserId: s.user_id,
                    });
                    onOpenChange(false);
                  }}
                  className="group rounded-md border border-border bg-card hover:border-primary/60 overflow-hidden text-left transition"
                >
                  <div className="aspect-square w-full bg-muted overflow-hidden">
                    <img
                      src={s.image_url}
                      alt={s.prompt ?? "Scene"}
                      loading="lazy"
                      className="h-full w-full object-cover group-hover:scale-[1.02] transition"
                    />
                  </div>
                  <div className="p-2 space-y-0.5">
                    <div className="text-[11px] text-foreground line-clamp-2">
                      {s.prompt ?? "(no prompt)"}
                    </div>
                    <div className="text-[10px] text-muted-foreground truncate">
                      {s.owner_display_name}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Full-size preview for a row's generated final image or video.
// Triggered from the small thumbnails on cards / table cells so the
// admin can actually see what was rendered without leaving the page.
interface MediaLightboxProps {
  url: string | null;
  kind: "image" | "video" | null;
  title?: string;
  onClose: () => void;
}

function MediaLightbox({ url, kind, title, onClose }: MediaLightboxProps) {
  const open = Boolean(url) && kind !== null;
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent className="max-w-5xl max-h-[92vh] p-0 overflow-hidden bg-black border-border">
        <DialogHeader className="sr-only">
          <DialogTitle>{title ?? "Preview"}</DialogTitle>
          <DialogDescription>
            Full-size preview of the rendered ad creative.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-center w-full h-full min-h-[60vh]">
          {url && kind === "image" && (
            <img
              src={url}
              alt={title ?? "Ad preview"}
              className="max-h-[88vh] max-w-full object-contain"
            />
          )}
          {url && kind === "video" && (
            <video
              src={url}
              controls
              autoPlay
              loop
              playsInline
              className="max-h-[88vh] max-w-full"
            />
          )}
        </div>
        {url && (
          <div className="absolute bottom-2 left-1/2 -translate-x-1/2 text-[11px] text-white/60 bg-black/60 px-2 py-1 rounded backdrop-blur-sm max-w-[90%] truncate">
            <a href={url} target="_blank" rel="noreferrer" className="hover:text-white">
              {url}
            </a>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

interface CsvDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onImport: (rows: CsvRow[]) => void;
  importing: boolean;
}

function CsvDialog({ open, onOpenChange, onImport, importing }: CsvDialogProps) {
  const [rows, setRows] = useState<CsvRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) {
      setRows([]);
      setErr(null);
      if (inputRef.current) inputRef.current.value = "";
    }
  }, [open]);

  const handleFile = async (file: File | null) => {
    setErr(null);
    setRows([]);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith(".csv")) {
      setErr("Please select a .csv file");
      return;
    }
    try {
      const text = await file.text();
      const grid = parseCsv(text);
      const parsed = csvRowsToObjects(grid);
      if (parsed.length === 0) {
        setErr(
          "No rows parsed. Check the header row and that at least `title` or `external_ref` is populated.",
        );
        return;
      }
      setRows(parsed);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Import from CSV</DialogTitle>
          <DialogDescription>
            Upsert by <code className="text-xs">external_ref</code>. Re-imports
            update existing rows.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="text-xs text-muted-foreground">
            Expected columns (header row required):{" "}
            <code className="text-xs">
              external_ref, title, brief, cta_text, creative_spec,
              target_audience, lipsync_script
            </code>
          </div>
          <Input
            ref={inputRef}
            type="file"
            accept=".csv,text/csv"
            onChange={(e) => handleFile(e.target.files?.[0] ?? null)}
          />
          {err && (
            <div className="text-xs text-red-400 flex items-center gap-2">
              <AlertTriangle className="h-3 w-3" /> {err}
            </div>
          )}
          {rows.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs text-muted-foreground">
                Parsed {rows.length} row{rows.length === 1 ? "" : "s"}. Showing
                first {Math.min(5, rows.length)}:
              </div>
              <div className="rounded border border-border bg-muted/30 text-[11px] font-mono divide-y divide-border max-h-52 overflow-auto">
                <div className="p-2 bg-muted/60 text-[10px] uppercase tracking-wider text-muted-foreground flex gap-3">
                  <span className="w-20 shrink-0">external_ref</span>
                  <span className="flex-1">title · lipsync_script</span>
                </div>
                {rows.slice(0, 5).map((r, i) => (
                  <div key={i} className="p-2 flex gap-3">
                    <span className="w-20 shrink-0 text-muted-foreground truncate">
                      {r.external_ref}
                    </span>
                    <div className="flex-1 min-w-0 space-y-0.5">
                      <div className="truncate font-semibold">{r.title}</div>
                      {r.lipsync_script && (
                        <div className="truncate text-foreground/70">
                          {r.lipsync_script}
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={importing}
          >
            Cancel
          </Button>
          <Button
            onClick={() => onImport(rows)}
            disabled={importing || rows.length === 0}
          >
            {importing && <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />}
            Import {rows.length > 0 ? `${rows.length}` : ""}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

interface LaunchDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  row: BacklogRow | null;
  adSets: AdSetOption[];
  adSetsLoading: boolean;
  onSubmit: (fields: LaunchFormFields) => void;
  launching: boolean;
}

function LaunchDialog({
  open,
  onOpenChange,
  row,
  adSets,
  adSetsLoading,
  onSubmit,
  launching,
}: LaunchDialogProps) {
  const [fields, setFields] = useState<LaunchFormFields>(() =>
    rowToLaunchFields(row),
  );

  // Re-initialize from the row whenever the dialog opens with a new row.
  useEffect(() => {
    if (open) setFields(rowToLaunchFields(row));
  }, [open, row]);

  const isHttps = (() => {
    try {
      const u = new URL(fields.destination_url);
      return u.protocol === "https:";
    } catch {
      return false;
    }
  })();

  const adSetIdTrim = fields.ad_set_id.trim();
  const primaryTextTrim = fields.primary_text.trim();
  const destTrim = fields.destination_url.trim();

  // Decide the submit button label + disabled state per the spec's priority
  // order. The first failing rule wins; if every gate passes, the button
  // reads "Launch (will be PAUSED)".
  let submitLabel = "Launch (will be PAUSED)";
  let disabled = launching;
  if (adSetIdTrim.length === 0) {
    submitLabel = "Pick Ad Set first";
    disabled = true;
  } else if (destTrim.length === 0 || !isHttps) {
    submitLabel = "Set destination URL";
    disabled = true;
  } else if (primaryTextTrim.length === 0) {
    submitLabel = "Add primary text";
    disabled = true;
  }

  const hasAdSets = adSets.length > 0;

  const primaryLen = fields.primary_text.length;
  const primaryOverRecommended = primaryLen > PRIMARY_TEXT_RECOMMENDED_CHARS;
  const headlineLen = fields.headline.length;
  const headlineOverMax = headlineLen > HEADLINE_MAX_CHARS;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* !flex overrides DialogContent's base `grid` so the scrolling
          child below actually flex-grows into the remaining space. */}
      <DialogContent className="max-w-2xl max-h-[85vh] overflow-hidden !flex flex-col">
        <DialogHeader>
          <DialogTitle>Launch ad (PAUSED)</DialogTitle>
          <DialogDescription>
            Uploads the video to Meta, creates the creative + ad, and leaves it
            PAUSED. Activate in Ads Manager when you're ready.
          </DialogDescription>
        </DialogHeader>
        {/* Plain scrolling div rather than Radix ScrollArea: inside a flex
            column, Radix's Viewport h-full resolves to auto in Chromium and
            the viewport grows to fit content instead of clipping. */}
        <div className="flex-1 min-h-0 overflow-y-auto pr-4">
          <div className="space-y-3">
            {/* Preview block — shows exactly what Meta will render */}
            {row && (
              <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2">
                <div className="text-[11px] uppercase tracking-wider text-muted-foreground">
                  Preview — what Meta will show
                </div>
                <div className="text-sm font-semibold text-foreground">
                  {row.title || "(untitled)"}
                </div>
                {row.lipsync_script && (
                  <div className="text-xs text-foreground/85">
                    <span className="text-muted-foreground">Script: </span>
                    {row.lipsync_script.split("\n")[0]}
                  </div>
                )}
                {row.final_video_url && (
                  <div className="flex items-center gap-2 text-xs">
                    <Play className="h-3 w-3 text-muted-foreground" />
                    <a
                      href={row.final_video_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-primary hover:underline truncate"
                    >
                      Open final video
                    </a>
                  </div>
                )}
                <div className="pt-2 border-t border-border/60 space-y-1">
                  <div className="text-xs text-foreground/85">
                    <span className="text-muted-foreground">
                      Headline overlay:{" "}
                    </span>
                    {fields.headline || (
                      <span className="italic text-muted-foreground">
                        (none)
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-foreground/75 line-clamp-3">
                    <span className="text-muted-foreground">
                      Primary text:{" "}
                    </span>
                    {fields.primary_text || (
                      <span className="italic text-muted-foreground">
                        (none)
                      </span>
                    )}
                  </div>
                  <div className="text-xs text-foreground/75 truncate">
                    <span className="text-muted-foreground">
                      Destination URL:{" "}
                    </span>
                    {fields.destination_url || (
                      <span className="italic text-muted-foreground">
                        (none)
                      </span>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* 1. Ad set */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Ad Set <span className="text-red-400">*</span>
              </label>
              {adSetsLoading ? (
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Loader2 className="h-3 w-3 animate-spin" /> Loading ad sets…
                </div>
              ) : hasAdSets ? (
                <Select
                  value={fields.ad_set_id}
                  onValueChange={(v) =>
                    setFields((f) => ({ ...f, ad_set_id: v }))
                  }
                >
                  <SelectTrigger>
                    <SelectValue placeholder="Select an Ad Set" />
                  </SelectTrigger>
                  <SelectContent>
                    {adSets.map((a) => {
                      const tag =
                        a.status && a.status !== "ACTIVE" ? ` · ${a.status}` : "";
                      const camp = a.campaign_name ? ` — ${a.campaign_name}` : "";
                      return (
                        <SelectItem key={a.id} value={a.id}>
                          {a.name}
                          {camp}
                          {tag}
                        </SelectItem>
                      );
                    })}
                  </SelectContent>
                </Select>
              ) : (
                <>
                  <Input
                    value={fields.ad_set_id}
                    onChange={(e) =>
                      setFields((f) => ({ ...f, ad_set_id: e.target.value }))
                    }
                    placeholder="Paste Ad Set ID (e.g. 1234567890)"
                  />
                  <div className="text-[11px] text-muted-foreground">
                    No ad sets detected yet. Paste an Ad Set ID from Ads
                    Manager.
                  </div>
                </>
              )}
            </div>

            {/* 2. Primary text */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Primary text <span className="text-red-400">*</span>
              </label>
              <Textarea
                value={fields.primary_text}
                onChange={(e) =>
                  setFields((f) => ({ ...f, primary_text: e.target.value }))
                }
                placeholder="Shown above the video. Meta visually truncates around 125 chars."
                rows={3}
              />
              <div
                className={`text-[11px] ${
                  primaryOverRecommended
                    ? "text-red-400"
                    : "text-muted-foreground"
                }`}
              >
                {primaryLen}/{PRIMARY_TEXT_RECOMMENDED_CHARS} chars visible
              </div>
            </div>

            {/* 3. Headline */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Headline
              </label>
              <Input
                value={fields.headline}
                onChange={(e) =>
                  setFields((f) => ({ ...f, headline: e.target.value }))
                }
                placeholder="Shown below the video near the CTA button."
              />
              <div
                className={`text-[11px] ${
                  headlineOverMax ? "text-red-400" : "text-muted-foreground"
                }`}
              >
                {headlineLen}/{HEADLINE_MAX_CHARS} chars max
                {headlineOverMax ? " — will be truncated by the server" : ""}
              </div>
            </div>

            {/* 4. Destination URL */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Destination URL <span className="text-red-400">*</span>
              </label>
              <Input
                value={fields.destination_url}
                onChange={(e) =>
                  setFields((f) => ({ ...f, destination_url: e.target.value }))
                }
                placeholder="https://..."
              />
              {!isHttps && fields.destination_url.length > 0 && (
                <div className="text-[11px] text-red-400">
                  Must be an https:// URL.
                </div>
              )}
            </div>

            {/* 5. CTA */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Call to action
              </label>
              <Select
                value={fields.cta_type}
                onValueChange={(v) =>
                  setFields((f) => ({ ...f, cta_type: v as MetaCtaType }))
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {META_CTA_OPTIONS.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            {/* 6. Link description (optional) */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Link description
              </label>
              <Input
                value={fields.link_description}
                onChange={(e) =>
                  setFields((f) => ({
                    ...f,
                    link_description: e.target.value,
                  }))
                }
                placeholder="Optional"
              />
              <div className="text-[11px] text-muted-foreground">
                Optional short subtext below headline. Often skipped.
              </div>
            </div>

            {/* 7. Ad name override */}
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">
                Ad name (optional)
              </label>
              <Input
                value={fields.ad_name_override}
                onChange={(e) =>
                  setFields((f) => ({
                    ...f,
                    ad_name_override: e.target.value,
                  }))
                }
                placeholder={row?.title ?? "Uses ad_backlog.title by default"}
              />
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={launching}
          >
            Cancel
          </Button>
          <Button onClick={() => onSubmit(fields)} disabled={disabled}>
            {launching && <Loader2 className="h-3.5 w-3.5 mr-2 animate-spin" />}
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------- Column wrapper ----------

interface ColumnProps {
  title: string;
  count: number;
  accent?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
}

function Column({ title, count, accent, children, action }: ColumnProps) {
  return (
    <div className="flex flex-col rounded-lg border border-border bg-card/30 min-h-[60vh]">
      <div className="px-3 py-2 border-b border-border flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h3 className={`text-sm font-semibold ${accent ?? "text-foreground"}`}>
            {title}
          </h3>
          <Badge variant="secondary" className="text-[10px]">
            [{count}]
          </Badge>
        </div>
        {action}
      </div>
      <div className="p-2 space-y-2 overflow-y-auto flex-1">{children}</div>
    </div>
  );
}

// ============================================================================
// Meta Ads connection panel — uses a separate OAuth flow from the autopilot
// (see useFacebookAdsSDK) so a regular user connecting autopilot never sees
// the ads_read / ads_management consent dialog.
// ============================================================================

function MetaAdsConnectionPanel() {
  const ads = useFacebookAdsSDK();
  const { toast } = useToast();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerAccounts, setPickerAccounts] = useState<MetaAdAccount[]>([]);
  const [pickerSelected, setPickerSelected] = useState<string | null>(null);
  const [pickerSaving, setPickerSaving] = useState(false);
  const [createCampaignOpen, setCreateCampaignOpen] = useState(false);
  const [createAdSetOpen, setCreateAdSetOpen] = useState(false);
  const [manageCampaignsOpen, setManageCampaignsOpen] = useState(false);
  const [manageAdSetsOpen, setManageAdSetsOpen] = useState(false);
  const [editingAdSetId, setEditingAdSetId] = useState<string | null>(null);

  const handleConnect = async () => {
    try {
      const result = await ads.connectAds();
      if (result.adAccounts.length > 1 && !result.autoSelectedAdAccountId) {
        setPickerAccounts(result.adAccounts);
        setPickerSelected(result.adAccounts[0]?.id ?? null);
        setPickerOpen(true);
        toast({
          title: "Pick an ad account",
          description: `${result.adAccounts.length} ad accounts found — choose which one to use.`,
        });
      } else {
        toast({
          title: "Meta Ads connected",
          description: result.autoSelectedAdAccountId
            ? `Using ${result.autoSelectedAdAccountId}`
            : "Ready to pull insights.",
        });
      }
    } catch (err) {
      toast({
        title: "Connect failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    }
  };

  const handleSavePicker = async () => {
    if (!pickerSelected) return;
    setPickerSaving(true);
    try {
      await ads.selectAdAccount(pickerSelected);
      toast({ title: "Ad account selected" });
      setPickerOpen(false);
    } catch (err) {
      toast({
        title: "Failed to select ad account",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setPickerSaving(false);
    }
  };

  const handleSwitch = (newId: string) => {
    void (async () => {
      try {
        await ads.selectAdAccount(newId);
        toast({ title: "Switched ad account" });
      } catch (err) {
        toast({
          title: "Switch failed",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        });
      }
    })();
  };

  const handleDisconnect = async () => {
    try {
      await ads.disconnect();
      toast({ title: "Disconnected from Meta Ads" });
    } catch (err) {
      toast({
        title: "Disconnect failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    }
  };

  const primary = ads.adAccounts.find((a) => a.id === ads.primaryAdAccountId);

  return (
    <>
      <CardV2 className="px-5 py-4 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        <div className="flex items-center gap-3 flex-wrap min-w-0">
          <div className="flex flex-col gap-0.5 min-w-0">
            <div className="text-[11px] font-bold tracking-[0.1em] uppercase text-magenta">
              Meta Ads
            </div>
            <div className="text-[15px] font-bold text-deepblue tracking-[-0.01em]">
              {ads.isConnected && primary ? "Connected ad account" : "Connection"}
            </div>
          </div>
          {ads.isLoading ? (
            <span className="text-[12px] text-muted-ink inline-flex items-center gap-1.5">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading…
            </span>
          ) : ads.isConnected && primary ? (
            <div className="flex items-center gap-2 flex-wrap min-w-0">
              <PillV2 variant="success">
                <span className="w-1.5 h-1.5 rounded-full bg-current" />
                Connected
              </PillV2>
              <span className="text-[13px] font-semibold text-deepblue truncate">
                {primary.name || primary.id}
              </span>
              {primary.business_name && (
                <span className="text-[12px] text-muted-ink truncate">· {primary.business_name}</span>
              )}
              {primary.currency && (
                <PillV2 variant="default">{primary.currency}</PillV2>
              )}
            </div>
          ) : (
            <span className="text-[12px] text-muted-ink">
              Not connected — using the env-var token until a connection is added.
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {ads.isConnected && ads.adAccounts.length > 1 && (
            <Select
              value={ads.primaryAdAccountId ?? ""}
              onValueChange={handleSwitch}
            >
              <SelectTrigger className="h-9 min-w-[200px] text-xs">
                <SelectValue placeholder="Switch account" />
              </SelectTrigger>
              <SelectContent>
                {ads.adAccounts.map((a) => (
                  <SelectItem key={a.id} value={a.id} className="text-xs">
                    {a.name || a.id}
                    {a.business_name ? ` · ${a.business_name}` : ""}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Button
            size="sm"
            variant={ads.isConnected ? "outline" : "default"}
            onClick={handleConnect}
            // Only disable while a connect is in flight. If the FB SDK
            // hasn't loaded (ad blocker, Brave Shields, network), let the
            // click through — connectAds throws a clear error which we
            // surface as a toast. Better than a silent gray-out.
            disabled={ads.isConnecting}
            className={
              ads.isConnected
                ? undefined
                : "bg-brand-grad text-white border-0 shadow-[0_6px_20px_-6px_rgba(201,91,196,0.55)]"
            }
          >
            {ads.isConnecting ? (
              <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
            ) : (
              <Plus className="h-3 w-3 mr-1.5" />
            )}
            {ads.isConnected ? "Reconnect" : "Connect Meta Ads"}
          </Button>
          {!ads.isLoaded && !ads.isConnecting && !ads.isConnected && !ads.error && (
            <span className="text-[11px] text-muted-ink inline-flex items-center gap-1">
              <Loader2 className="h-3 w-3 animate-spin" />
              SDK loading…
            </span>
          )}
          {ads.error && !ads.isConnected && (
            <span className="text-[11px] text-red-600 max-w-[260px] leading-tight" title={ads.error}>
              {ads.error}
            </span>
          )}
          {ads.isConnected && (
            <>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCreateCampaignOpen(true)}
              >
                <Plus className="h-3 w-3 mr-1.5" />
                New campaign
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => setCreateAdSetOpen(true)}
              >
                <Plus className="h-3 w-3 mr-1.5" />
                New ad set
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setManageCampaignsOpen(true)}
              >
                Manage campaigns
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setManageAdSetsOpen(true)}
              >
                Manage ad sets
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={handleDisconnect}
                className="text-red-600 hover:text-red-700"
              >
                Disconnect
              </Button>
            </>
          )}
        </div>
      </CardV2>

      <CreateCampaignDialog
        open={createCampaignOpen}
        onOpenChange={setCreateCampaignOpen}
      />
      <CreateAdSetDialog
        open={createAdSetOpen}
        onOpenChange={setCreateAdSetOpen}
      />
      <ManageCampaignsDialog
        open={manageCampaignsOpen}
        onOpenChange={setManageCampaignsOpen}
      />
      <ManageAdSetsDialog
        open={manageAdSetsOpen}
        onOpenChange={setManageAdSetsOpen}
        onEdit={(id) => {
          setManageAdSetsOpen(false);
          setEditingAdSetId(id);
        }}
      />
      <EditAdSetDialog
        adsetId={editingAdSetId}
        onClose={() => setEditingAdSetId(null)}
      />

      <Dialog open={pickerOpen} onOpenChange={setPickerOpen}>
        <DialogContent className="sm:max-w-md font-jakarta">
          <DialogHeader>
            <DialogTitle className="text-deepblue">Pick an ad account</DialogTitle>
            <DialogDescription>
              You have access to {pickerAccounts.length} ad accounts. Choose
              which one this dashboard should pull from. You can switch later.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2 max-h-[400px] overflow-y-auto">
            {pickerAccounts.map((acc) => (
              <button
                key={acc.id}
                type="button"
                onClick={() => setPickerSelected(acc.id)}
                className={`w-full text-left rounded-md border p-3 transition-colors ${
                  pickerSelected === acc.id
                    ? "border-magenta-600 bg-magenta-50/40"
                    : "border-line-1 hover:bg-muted/40"
                }`}
              >
                <div className="text-sm font-medium text-deepblue">
                  {acc.name || acc.id}
                </div>
                <div className="text-[11px] text-muted-ink">
                  {acc.id}
                  {acc.business_name ? ` · ${acc.business_name}` : ""}
                  {acc.currency ? ` · ${acc.currency}` : ""}
                </div>
              </button>
            ))}
          </div>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => setPickerOpen(false)}
              disabled={pickerSaving}
            >
              Cancel
            </Button>
            <Button
              onClick={handleSavePicker}
              disabled={!pickerSelected || pickerSaving}
            >
              {pickerSaving ? (
                <Loader2 className="h-3 w-3 mr-1.5 animate-spin" />
              ) : null}
              Use this account
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ============================================================================
// CreateCampaignDialog — minimal create flow. Defaults status to PAUSED so
// an unattended creation never auto-spends. Special Ad Category required
// for housing/realtor traffic — Meta rejects without it once flagged.
// ============================================================================

const CAMPAIGN_OBJECTIVES = [
  { value: "OUTCOME_TRAFFIC", label: "Traffic" },
  { value: "OUTCOME_LEADS", label: "Leads" },
  { value: "OUTCOME_SALES", label: "Sales / Conversions" },
  { value: "OUTCOME_AWARENESS", label: "Awareness" },
  { value: "OUTCOME_ENGAGEMENT", label: "Engagement" },
  { value: "OUTCOME_APP_PROMOTION", label: "App promotion" },
] as const;

const SPECIAL_AD_CATEGORIES = [
  { value: "HOUSING", label: "Housing (real estate, mortgage)" },
  { value: "EMPLOYMENT", label: "Employment" },
  { value: "CREDIT", label: "Credit" },
  { value: "FINANCIAL_PRODUCTS_SERVICES", label: "Financial products" },
  { value: "ISSUES_ELECTIONS_POLITICS", label: "Issues / elections / politics" },
  { value: "ONLINE_GAMBLING_AND_GAMING", label: "Online gambling" },
] as const;

interface CreateCampaignDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}

function CreateCampaignDialog({ open, onOpenChange }: CreateCampaignDialogProps) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [objective, setObjective] = useState<string>("OUTCOME_LEADS");
  const [category, setCategory] = useState<string>("HOUSING");
  const [statusActive, setStatusActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) {
      setName("");
      setObjective("OUTCOME_LEADS");
      setCategory("HOUSING");
      setStatusActive(false);
      setSubmitting(false);
    }
  }, [open]);

  const handleSubmit = async () => {
    if (!name.trim()) {
      toast({ title: "Name required", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-create-campaign", {
        body: {
          name: name.trim(),
          objective,
          special_ad_categories: category === "NONE" ? [] : [category],
          status: statusActive ? "ACTIVE" : "PAUSED",
        },
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Create failed");
      toast({
        title: "Campaign created",
        description: `${data.name} · ${statusActive ? "ACTIVE" : "PAUSED"} · ID ${data.campaign_id}`,
      });
      onOpenChange(false);
    } catch (err) {
      toast({
        title: "Create failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">New campaign</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Creates a campaign in the connected ad account. Defaults to PAUSED
            so it won't spend until you turn it on. You'll create an ad set
            inside it next.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <label className="text-xs font-medium text-deepblue">Name</label>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Realtor_Conv_FaceFWD_Q3"
              className="mt-1"
              disabled={submitting}
            />
          </div>
          <div>
            <label className="text-xs font-medium text-deepblue">Objective</label>
            <Select value={objective} onValueChange={setObjective} disabled={submitting}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                {CAMPAIGN_OBJECTIVES.map((o) => (
                  <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <label className="text-xs font-medium text-deepblue">Special Ad Category</label>
            <Select value={category} onValueChange={setCategory} disabled={submitting}>
              <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="NONE">None</SelectItem>
                {SPECIAL_AD_CATEGORIES.map((c) => (
                  <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-ink mt-1">
              Realtors must use HOUSING. Required by Meta — campaigns without it
              get rejected once the account is flagged.
            </p>
          </div>
          <label className="flex items-center gap-2 text-xs text-deepblue">
            <input
              type="checkbox"
              checked={statusActive}
              onChange={(e) => setStatusActive(e.target.checked)}
              disabled={submitting}
            />
            Start as ACTIVE (default: PAUSED)
          </label>
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={submitting || !name.trim()}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
            Create campaign
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// CreateAdSetDialog — MVP targeting (countries + ZIPs + custom audiences),
// budget (daily/lifetime), schedule, optimization goal. Pixel + standard
// event surfaced as fields when OFFSITE_CONVERSIONS picked.
// ============================================================================

const OPTIMIZATION_GOALS = [
  { value: "OFFSITE_CONVERSIONS", label: "Conversions (pixel event)" },
  { value: "LEAD_GENERATION", label: "Leads" },
  { value: "LANDING_PAGE_VIEWS", label: "Landing page views" },
  { value: "LINK_CLICKS", label: "Link clicks" },
  { value: "THRUPLAY", label: "ThruPlay (video)" },
  { value: "POST_ENGAGEMENT", label: "Post engagement" },
  { value: "REACH", label: "Reach" },
  { value: "IMPRESSIONS", label: "Impressions" },
] as const;

const STANDARD_EVENTS = [
  "Purchase", "StartTrial", "Lead", "CompleteRegistration",
  "AddToCart", "InitiateCheckout", "Subscribe", "ViewContent", "Contact",
] as const;

interface MetaCampaignOption {
  id: string;
  name: string;
  status: string;
  objective: string | null;
  special_ad_categories: string[];
  daily_budget_cents?: number | null;
  lifetime_budget_cents?: number | null;
}

interface MetaCustomAudienceOption {
  id: string;
  name: string;
  subtype: string | null;
  approximate_size: number | null;
  is_ready: boolean;
}

interface CreateAdSetDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}

function CreateAdSetDialog({ open, onOpenChange }: CreateAdSetDialogProps) {
  const { toast } = useToast();
  const [campaigns, setCampaigns] = useState<MetaCampaignOption[]>([]);
  const [audiences, setAudiences] = useState<MetaCustomAudienceOption[]>([]);
  const [loadingMeta, setLoadingMeta] = useState(false);

  const [name, setName] = useState("");
  const [campaignId, setCampaignId] = useState<string>("");
  const [optimizationGoal, setOptimizationGoal] = useState<string>("OFFSITE_CONVERSIONS");
  const [pixelId, setPixelId] = useState("");
  const [customEvent, setCustomEvent] = useState<string>("Lead");

  const [budgetType, setBudgetType] = useState<"daily" | "lifetime">("daily");
  const [budgetDollars, setBudgetDollars] = useState<string>("50");
  const [startTime, setStartTime] = useState<string>(() => {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  });
  const [endTime, setEndTime] = useState<string>("");

  const [ageMin, setAgeMin] = useState<number>(18);
  const [ageMax, setAgeMax] = useState<number>(65);
  const [countries, setCountries] = useState<string>("US");
  const [zips, setZips] = useState<string>("");
  const [includedAudienceIds, setIncludedAudienceIds] = useState<string[]>([]);
  const [excludedAudienceIds, setExcludedAudienceIds] = useState<string[]>([]);

  const [statusActive, setStatusActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Reset on close.
  useEffect(() => {
    if (!open) {
      setName("");
      setCampaignId("");
      setOptimizationGoal("OFFSITE_CONVERSIONS");
      setPixelId("");
      setCustomEvent("Lead");
      setBudgetType("daily");
      setBudgetDollars("50");
      setEndTime("");
      setAgeMin(18);
      setAgeMax(65);
      setCountries("US");
      setZips("");
      setIncludedAudienceIds([]);
      setExcludedAudienceIds([]);
      setStatusActive(false);
      setSubmitting(false);
    }
  }, [open]);

  // Fetch campaigns + audiences when dialog opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    (async () => {
      setLoadingMeta(true);
      try {
        const [campaignsResp, audiencesResp] = await Promise.all([
          supabase.functions.invoke("admin-meta-list-campaigns", { body: {} }),
          supabase.functions.invoke("admin-meta-list-custom-audiences", { body: {} }),
        ]);
        if (cancelled) return;
        if (campaignsResp.error) {
          console.error("[CreateAdSet] campaigns load error:", campaignsResp.error);
        } else if (campaignsResp.data?.success) {
          setCampaigns(campaignsResp.data.campaigns || []);
          // Default to first ACTIVE campaign if none selected yet.
          const active = (campaignsResp.data.campaigns || []).find((c: MetaCampaignOption) => c.status === "ACTIVE");
          if (active) setCampaignId(active.id);
          else if ((campaignsResp.data.campaigns || []).length > 0) {
            setCampaignId(campaignsResp.data.campaigns[0].id);
          }
        }
        if (audiencesResp.error) {
          console.error("[CreateAdSet] audiences load error:", audiencesResp.error);
        } else if (audiencesResp.data?.success) {
          setAudiences(audiencesResp.data.audiences || []);
        }
      } catch (err) {
        console.error("[CreateAdSet] meta load failed:", err);
      } finally {
        if (!cancelled) setLoadingMeta(false);
      }
    })();
    return () => { cancelled = true; };
  }, [open]);

  const handleSubmit = async () => {
    if (!name.trim()) {
      toast({ title: "Name required", variant: "destructive" });
      return;
    }
    if (!campaignId) {
      toast({ title: "Pick a campaign", variant: "destructive" });
      return;
    }
    const budgetNum = parseFloat(budgetDollars);
    if (!Number.isFinite(budgetNum) || budgetNum < 1) {
      toast({ title: "Budget must be at least $1", variant: "destructive" });
      return;
    }
    if (optimizationGoal === "OFFSITE_CONVERSIONS" && !pixelId.trim()) {
      toast({ title: "Pixel ID required for conversion ad sets", variant: "destructive" });
      return;
    }
    if (budgetType === "lifetime" && !endTime) {
      toast({ title: "End time required for lifetime budget", variant: "destructive" });
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        name: name.trim(),
        campaign_id: campaignId,
        optimization_goal: optimizationGoal,
        start_time: new Date(startTime).toISOString(),
        age_min: ageMin,
        age_max: ageMax,
        countries: countries.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean),
        zips: zips.split(",").map((z) => z.trim()).filter(Boolean),
        custom_audience_ids: includedAudienceIds,
        excluded_custom_audience_ids: excludedAudienceIds,
        status: statusActive ? "ACTIVE" : "PAUSED",
      };
      if (budgetType === "daily") payload.daily_budget_dollars = budgetNum;
      else payload.lifetime_budget_dollars = budgetNum;
      if (endTime) payload.end_time = new Date(endTime).toISOString();
      if (optimizationGoal === "OFFSITE_CONVERSIONS") {
        payload.pixel_id = pixelId.trim();
        payload.custom_event_type = customEvent;
      }

      const { data, error } = await supabase.functions.invoke("admin-meta-create-adset", {
        body: payload,
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Create failed");
      toast({
        title: "Ad set created",
        description: `${data.name} · ${statusActive ? "ACTIVE" : "PAUSED"} · ID ${data.adset_id}`,
      });
      onOpenChange(false);
    } catch (err) {
      toast({
        title: "Create failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">New ad set</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Creates an ad set inside an existing campaign. Defaults to PAUSED.
            Targeting is intentionally minimal here — countries, ZIPs, and
            custom audiences. For more complex targeting, edit the ad set in
            Ads Manager after creation.
          </DialogDescription>
        </DialogHeader>

        {loadingMeta ? (
          <div className="text-xs text-muted-ink inline-flex items-center gap-1.5 py-4">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading campaigns and audiences…
          </div>
        ) : (
          <div className="space-y-4">
            {/* Basics */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Name</label>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Realtorv2_Conv_FaceFWD_adset"
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Parent campaign</label>
                <Select value={campaignId} onValueChange={setCampaignId} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue placeholder="Pick a campaign" /></SelectTrigger>
                  <SelectContent>
                    {campaigns.length === 0 ? (
                      <div className="px-3 py-2 text-xs text-muted-ink">No campaigns yet — create one first.</div>
                    ) : (
                      campaigns.map((c) => (
                        <SelectItem key={c.id} value={c.id}>
                          {c.name} · {c.status}
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
              </div>
            </div>

            {/* Optimization */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Optimization goal</label>
                <Select value={optimizationGoal} onValueChange={setOptimizationGoal} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {OPTIMIZATION_GOALS.map((g) => (
                      <SelectItem key={g.value} value={g.value}>{g.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              {optimizationGoal === "OFFSITE_CONVERSIONS" && (
                <>
                  <div>
                    <label className="text-xs font-medium text-deepblue">Standard event</label>
                    <Select value={customEvent} onValueChange={setCustomEvent} disabled={submitting}>
                      <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {STANDARD_EVENTS.map((e) => (
                          <SelectItem key={e} value={e}>{e}</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className="md:col-span-2">
                    <label className="text-xs font-medium text-deepblue">Pixel ID</label>
                    <Input
                      value={pixelId}
                      onChange={(e) => setPixelId(e.target.value)}
                      placeholder="1234567890123456"
                      className="mt-1"
                      disabled={submitting}
                    />
                  </div>
                </>
              )}
            </div>

            {/* Budget + schedule */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Budget type</label>
                <Select value={budgetType} onValueChange={(v) => setBudgetType(v as "daily" | "lifetime")} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="daily">Daily</SelectItem>
                    <SelectItem value="lifetime">Lifetime</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Amount (USD)</label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={budgetDollars}
                  onChange={(e) => setBudgetDollars(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Start time</label>
                <Input
                  type="datetime-local"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              {budgetType === "lifetime" && (
                <div className="md:col-span-3">
                  <label className="text-xs font-medium text-deepblue">End time (required for lifetime budget)</label>
                  <Input
                    type="datetime-local"
                    value={endTime}
                    onChange={(e) => setEndTime(e.target.value)}
                    className="mt-1"
                    disabled={submitting}
                  />
                </div>
              )}
            </div>

            {/* Geo + age */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Age min</label>
                <Input
                  type="number"
                  min="18"
                  max="65"
                  value={ageMin}
                  onChange={(e) => setAgeMin(parseInt(e.target.value, 10) || 18)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Age max</label>
                <Input
                  type="number"
                  min="18"
                  max="65"
                  value={ageMax}
                  onChange={(e) => setAgeMax(parseInt(e.target.value, 10) || 65)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Countries (codes, comma-sep)</label>
                <Input
                  value={countries}
                  onChange={(e) => setCountries(e.target.value)}
                  placeholder="US, CA"
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div className="md:col-span-3">
                <label className="text-xs font-medium text-deepblue">ZIPs (comma-sep, optional)</label>
                <Input
                  value={zips}
                  onChange={(e) => setZips(e.target.value)}
                  placeholder="90210, 10001, 77019"
                  className="mt-1"
                  disabled={submitting}
                />
                <p className="text-[11px] text-muted-ink mt-1">
                  Leave empty to target the whole country. ZIPs override country-wide
                  targeting. Required for Special Ad Category (housing/employment/credit).
                </p>
              </div>
            </div>

            {/* Audiences */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">
                  Include custom audiences ({includedAudienceIds.length})
                </label>
                <div className="mt-1 max-h-[140px] overflow-y-auto rounded-md border border-line-1 p-2 space-y-1">
                  {audiences.length === 0 ? (
                    <div className="text-xs text-muted-ink">No custom audiences in this ad account.</div>
                  ) : (
                    audiences.map((a) => (
                      <label
                        key={a.id}
                        className={`flex items-center gap-2 text-xs ${a.is_ready ? "" : "text-muted-ink"}`}
                      >
                        <input
                          type="checkbox"
                          checked={includedAudienceIds.includes(a.id)}
                          onChange={(e) => {
                            setIncludedAudienceIds((prev) =>
                              e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id),
                            );
                            // Mutual exclusion: if including, drop from excluded.
                            if (e.target.checked) {
                              setExcludedAudienceIds((prev) => prev.filter((x) => x !== a.id));
                            }
                          }}
                          disabled={submitting}
                        />
                        <span className="truncate" title={a.name}>{a.name}</span>
                        {!a.is_ready && <span className="text-[10px]">(not ready)</span>}
                      </label>
                    ))
                  )}
                </div>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">
                  Exclude custom audiences ({excludedAudienceIds.length})
                </label>
                <div className="mt-1 max-h-[140px] overflow-y-auto rounded-md border border-line-1 p-2 space-y-1">
                  {audiences.length === 0 ? (
                    <div className="text-xs text-muted-ink">No custom audiences in this ad account.</div>
                  ) : (
                    audiences.map((a) => (
                      <label
                        key={a.id}
                        className={`flex items-center gap-2 text-xs ${a.is_ready ? "" : "text-muted-ink"}`}
                      >
                        <input
                          type="checkbox"
                          checked={excludedAudienceIds.includes(a.id)}
                          onChange={(e) => {
                            setExcludedAudienceIds((prev) =>
                              e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id),
                            );
                            if (e.target.checked) {
                              setIncludedAudienceIds((prev) => prev.filter((x) => x !== a.id));
                            }
                          }}
                          disabled={submitting}
                        />
                        <span className="truncate" title={a.name}>{a.name}</span>
                      </label>
                    ))
                  )}
                </div>
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs text-deepblue">
              <input
                type="checkbox"
                checked={statusActive}
                onChange={(e) => setStatusActive(e.target.checked)}
                disabled={submitting}
              />
              Start as ACTIVE (default: PAUSED)
            </label>
          </div>
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            Cancel
          </Button>
          <Button onClick={handleSubmit} disabled={submitting || loadingMeta}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
            Create ad set
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// ManageCampaignsDialog — list campaigns + Pause/Activate inline. Uses
// admin-meta-mutate with entity_type='campaign'.
// ============================================================================

interface ManageCampaignsDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}

function formatCents(c: number | null | undefined): string {
  if (c === null || c === undefined) return "—";
  return `$${(c / 100).toFixed(2)}`;
}

function ManageCampaignsDialog({ open, onOpenChange }: ManageCampaignsDialogProps) {
  const { toast } = useToast();
  const [items, setItems] = useState<MetaCampaignOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editingCampaign, setEditingCampaign] = useState<MetaCampaignOption | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-list-campaigns", { body: {} });
      if (error) throw error;
      if (data?.success) setItems(data.campaigns || []);
    } catch (err) {
      toast({
        title: "Failed to load campaigns",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  const toggleStatus = async (id: string, current: string) => {
    const action = current === "ACTIVE" ? "pause" : "activate";
    setBusyId(id);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-mutate", {
        body: { entity_type: "campaign", ad_id: id, action },
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Mutation failed");
      toast({ title: action === "pause" ? "Campaign paused" : "Campaign activated" });
      await refresh();
    } catch (err) {
      toast({
        title: "Status change failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[80vh] font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">Manage campaigns</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Toggle status on existing campaigns. Pausing a campaign pauses
            every ad set + ad below it.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="text-[12px] text-muted-ink inline-flex items-center gap-1.5 py-4">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading…
          </div>
        ) : (
          <div className="space-y-2 max-h-[500px] overflow-y-auto">
            {items.length === 0 ? (
              <div className="text-[12px] text-muted-ink py-4">No campaigns in this ad account.</div>
            ) : (
              items.map((c) => {
                const canToggle = c.status === "ACTIVE" || c.status === "PAUSED";
                return (
                  <div
                    key={c.id}
                    className="flex items-center justify-between gap-3 rounded-2xl border border-line-1 bg-white p-4 hover:bg-canvas-2/40 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-deepblue truncate" title={c.name}>
                        {c.name}
                      </div>
                      <div className="text-[11px] text-muted-ink">
                        {c.id} · {c.objective ?? "—"}
                        {c.special_ad_categories.length > 0 ? ` · ${c.special_ad_categories.join(", ")}` : ""}
                        {c.daily_budget_cents ? ` · ${formatCents(c.daily_budget_cents)}/day` : ""}
                        {c.lifetime_budget_cents ? ` · ${formatCents(c.lifetime_budget_cents)} lifetime` : ""}
                      </div>
                    </div>
                    <PillV2
                      variant={
                        c.status === "ACTIVE" ? "success"
                          : c.status === "PAUSED" ? "warn"
                          : "default"
                      }
                    >
                      {c.status}
                    </PillV2>
                    <Button
                      size="sm"
                      variant={c.status === "ACTIVE" ? "outline" : "default"}
                      onClick={() => toggleStatus(c.id, c.status)}
                      disabled={!canToggle || busyId === c.id}
                    >
                      {busyId === c.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : c.status === "ACTIVE" ? "Pause" : "Activate"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingCampaign(c)}>
                      <Pencil className="h-3 w-3 mr-1" /> Edit
                    </Button>
                  </div>
                );
              })
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
      <EditCampaignDialog
        campaign={editingCampaign}
        onClose={() => setEditingCampaign(null)}
        onSaved={() => {
          setEditingCampaign(null);
          refresh();
        }}
      />
    </Dialog>
  );
}

// ============================================================================
// EditCampaignDialog — edit name, status, special_ad_categories, budget
// (CBO campaigns only — ABO campaigns leave budget on the ad set).
// ============================================================================

interface EditCampaignDialogProps {
  campaign: MetaCampaignOption | null;
  onClose: () => void;
  onSaved: () => void;
}

function EditCampaignDialog({ campaign, onClose, onSaved }: EditCampaignDialogProps) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [statusActive, setStatusActive] = useState(false);
  const [category, setCategory] = useState<string>("NONE");
  const [budgetType, setBudgetType] = useState<"daily" | "lifetime" | "none">("none");
  const [budgetDollars, setBudgetDollars] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!campaign) return;
    setName(campaign.name);
    setStatusActive(campaign.status === "ACTIVE");
    setCategory(campaign.special_ad_categories[0] ?? "NONE");
    if (campaign.daily_budget_cents) {
      setBudgetType("daily");
      setBudgetDollars(String(campaign.daily_budget_cents / 100));
    } else if (campaign.lifetime_budget_cents) {
      setBudgetType("lifetime");
      setBudgetDollars(String(campaign.lifetime_budget_cents / 100));
    } else {
      // Ad-set-budget (ABO) campaign — no campaign-level budget.
      setBudgetType("none");
      setBudgetDollars("");
    }
  }, [campaign]);

  const handleSubmit = async () => {
    if (!campaign) return;
    if (!name.trim()) {
      toast({ title: "Name required", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        campaign_id: campaign.id,
        name: name.trim(),
        status: statusActive ? "ACTIVE" : "PAUSED",
        special_ad_categories: category === "NONE" ? [] : [category],
      };
      if (budgetType === "daily" && budgetDollars) {
        payload.daily_budget_dollars = parseFloat(budgetDollars);
      } else if (budgetType === "lifetime" && budgetDollars) {
        payload.lifetime_budget_dollars = parseFloat(budgetDollars);
      }
      const { data, error } = await supabase.functions.invoke("admin-meta-edit-campaign", { body: payload });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Edit failed");
      toast({ title: "Campaign updated", description: `Changed: ${(data.fields_updated || []).join(", ")}` });
      onSaved();
    } catch (err) {
      toast({
        title: "Edit failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={campaign !== null} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">Edit campaign</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Editable: name, status, Special Ad Category, budget (CBO campaigns
            only). For ABO campaigns the budget lives on the ad set.
          </DialogDescription>
        </DialogHeader>
        {campaign && (
          <div className="space-y-3">
            <div>
              <label className="text-xs font-medium text-deepblue">Name</label>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="mt-1"
                disabled={submitting}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-deepblue">Special Ad Category</label>
              <Select value={category} onValueChange={setCategory} disabled={submitting}>
                <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="NONE">None</SelectItem>
                  {SPECIAL_AD_CATEGORIES.map((c) => (
                    <SelectItem key={c.value} value={c.value}>{c.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Budget type</label>
                <Select value={budgetType} onValueChange={(v) => setBudgetType(v as typeof budgetType)} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="none">No campaign budget (ABO)</SelectItem>
                    <SelectItem value="daily">Daily (CBO)</SelectItem>
                    <SelectItem value="lifetime">Lifetime (CBO)</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Amount (USD)</label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={budgetDollars}
                  onChange={(e) => setBudgetDollars(e.target.value)}
                  className="mt-1"
                  disabled={submitting || budgetType === "none"}
                />
              </div>
            </div>
            <label className="flex items-center gap-2 text-xs text-deepblue">
              <input
                type="checkbox"
                checked={statusActive}
                onChange={(e) => setStatusActive(e.target.checked)}
                disabled={submitting}
              />
              Status: ACTIVE (uncheck to PAUSE)
            </label>
            <p className="text-[11px] text-muted-ink">
              Changing the budget type from "No campaign budget" to CBO is not
              always reversible — Meta requires a fresh campaign for some
              objectives. If this errors, create a new campaign instead.
            </p>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={submitting}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// ManageAdSetsDialog — list ad sets + Pause/Activate + Edit. Edit opens
// the EditAdSetDialog.
// ============================================================================

interface AdSetListItem {
  id: string;
  name: string;
  status: string;
  campaign_name: string | null;
  daily_budget_cents?: number | null;
  lifetime_budget_cents?: number | null;
}

interface ManageAdSetsDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onEdit: (adsetId: string) => void;
}

function ManageAdSetsDialog({ open, onOpenChange, onEdit }: ManageAdSetsDialogProps) {
  const { toast } = useToast();
  const [items, setItems] = useState<AdSetListItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [budgetEditing, setBudgetEditing] = useState<string | null>(null);
  const [budgetDraft, setBudgetDraft] = useState<string>("");
  const [duplicating, setDuplicating] = useState<AdSetListItem | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-list-ad-sets", { body: {} });
      if (error) throw error;
      if (data?.success) setItems(data.ad_sets || []);
    } catch (err) {
      toast({
        title: "Failed to load ad sets",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (open) refresh();
  }, [open, refresh]);

  const toggleStatus = async (id: string, current: string) => {
    const action = current === "ACTIVE" ? "pause" : "activate";
    setBusyId(id);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-mutate", {
        body: { entity_type: "adset", ad_id: id, action },
      });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Mutation failed");
      toast({ title: action === "pause" ? "Ad set paused" : "Ad set activated" });
      await refresh();
    } catch (err) {
      toast({
        title: "Status change failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  };

  const startBudgetEdit = (a: AdSetListItem) => {
    setBudgetEditing(a.id);
    if (a.daily_budget_cents) setBudgetDraft(String(a.daily_budget_cents / 100));
    else if (a.lifetime_budget_cents) setBudgetDraft(String(a.lifetime_budget_cents / 100));
    else setBudgetDraft("");
  };

  const commitBudgetEdit = async (a: AdSetListItem) => {
    const dollars = parseFloat(budgetDraft);
    if (!Number.isFinite(dollars) || dollars < 1) {
      toast({ title: "Budget must be at least $1", variant: "destructive" });
      setBudgetEditing(null);
      return;
    }
    // Only edit budget if the ad set has one of its own (not CBO inherited).
    const payload: Record<string, unknown> = { adset_id: a.id };
    if (a.daily_budget_cents) {
      payload.daily_budget_dollars = dollars;
    } else if (a.lifetime_budget_cents) {
      payload.lifetime_budget_dollars = dollars;
    } else {
      toast({
        title: "Ad set inherits budget from its campaign (CBO)",
        description: "Edit the campaign budget instead.",
        variant: "destructive",
      });
      setBudgetEditing(null);
      return;
    }
    setBusyId(a.id);
    try {
      const { data, error } = await supabase.functions.invoke("admin-meta-edit-adset", { body: payload });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Budget update failed");
      toast({ title: "Budget updated", description: `$${dollars.toFixed(2)}` });
      setBudgetEditing(null);
      await refresh();
    } catch (err) {
      toast({
        title: "Budget update failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl max-h-[80vh] font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">Manage ad sets</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Toggle status or open Edit to change budget, schedule, or
            targeting. Pausing an ad set pauses every ad below it.
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="text-[12px] text-muted-ink inline-flex items-center gap-1.5 py-4">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading…
          </div>
        ) : (
          <div className="space-y-2 max-h-[500px] overflow-y-auto">
            {items.length === 0 ? (
              <div className="text-[12px] text-muted-ink py-4">No ad sets in this ad account.</div>
            ) : (
              items.map((a) => {
                const canToggle = a.status === "ACTIVE" || a.status === "PAUSED";
                const hasBudget = a.daily_budget_cents || a.lifetime_budget_cents;
                const budgetSuffix = a.daily_budget_cents ? "/day" : a.lifetime_budget_cents ? " lifetime" : "";
                return (
                  <div
                    key={a.id}
                    className="flex items-center justify-between gap-3 rounded-2xl border border-line-1 bg-white p-4 hover:bg-canvas-2/40 transition-colors"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium text-deepblue truncate" title={a.name}>
                        {a.name}
                      </div>
                      <div className="text-[11px] text-muted-ink truncate">
                        {a.campaign_name ? `${a.campaign_name} · ` : ""}{a.id}
                      </div>
                    </div>
                    {budgetEditing === a.id ? (
                      <div className="flex items-center gap-1">
                        <span className="text-xs text-muted-ink">$</span>
                        <Input
                          type="number"
                          min="1"
                          step="0.01"
                          value={budgetDraft}
                          onChange={(e) => setBudgetDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") commitBudgetEdit(a);
                            if (e.key === "Escape") setBudgetEditing(null);
                          }}
                          autoFocus
                          className="h-7 w-[80px] text-xs"
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs"
                          onClick={() => commitBudgetEdit(a)}
                          disabled={busyId === a.id}
                        >
                          {busyId === a.id ? <Loader2 className="h-3 w-3 animate-spin" /> : "Save"}
                        </Button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => hasBudget && startBudgetEdit(a)}
                        disabled={!hasBudget}
                        className={`text-xs px-2 py-1 rounded ${
                          hasBudget
                            ? "text-deepblue hover:bg-muted/50 cursor-pointer"
                            : "text-muted-ink cursor-default"
                        }`}
                        title={hasBudget ? "Click to edit budget" : "Inherits from campaign (CBO)"}
                      >
                        {hasBudget
                          ? `${formatCents(a.daily_budget_cents ?? a.lifetime_budget_cents ?? null)}${budgetSuffix}`
                          : "CBO"}
                      </button>
                    )}
                    <PillV2
                      variant={
                        a.status === "ACTIVE" ? "success"
                          : a.status === "PAUSED" ? "warn"
                          : "default"
                      }
                    >
                      {a.status}
                    </PillV2>
                    <Button
                      size="sm"
                      variant={a.status === "ACTIVE" ? "outline" : "default"}
                      onClick={() => toggleStatus(a.id, a.status)}
                      disabled={!canToggle || busyId === a.id}
                    >
                      {busyId === a.id && budgetEditing !== a.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : a.status === "ACTIVE" ? "Pause" : "Activate"}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => onEdit(a.id)}>
                      <Pencil className="h-3 w-3 mr-1" /> Edit
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setDuplicating(a)}>
                      <Copy className="h-3 w-3 mr-1" /> Duplicate
                    </Button>
                  </div>
                );
              })
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
      <DuplicateAdSetDialog
        source={duplicating}
        onClose={() => setDuplicating(null)}
        onDuplicated={() => {
          setDuplicating(null);
          refresh();
        }}
      />
    </Dialog>
  );
}

// ============================================================================
// DuplicateAdSetDialog — wraps Meta's POST /{adset_id}/copies. Lets the user
// override name + budget; everything else (targeting, optimization, pixel)
// carries over from the source ad set.
// ============================================================================

interface DuplicateAdSetDialogProps {
  source: AdSetListItem | null;
  onClose: () => void;
  onDuplicated: () => void;
}

function DuplicateAdSetDialog({ source, onClose, onDuplicated }: DuplicateAdSetDialogProps) {
  const { toast } = useToast();
  const [newName, setNewName] = useState("");
  const [budgetType, setBudgetType] = useState<"keep" | "daily" | "lifetime">("keep");
  const [budgetDollars, setBudgetDollars] = useState<string>("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!source) return;
    setNewName(`${source.name} - Copy`);
    setBudgetType("keep");
    setBudgetDollars(
      source.daily_budget_cents
        ? String(source.daily_budget_cents / 100)
        : source.lifetime_budget_cents
          ? String(source.lifetime_budget_cents / 100)
          : "",
    );
  }, [source]);

  const handleSubmit = async () => {
    if (!source) return;
    if (!newName.trim()) {
      toast({ title: "New name required", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        source_adset_id: source.id,
        new_name: newName.trim(),
      };
      if (budgetType === "daily" && budgetDollars) {
        payload.daily_budget_dollars = parseFloat(budgetDollars);
      } else if (budgetType === "lifetime" && budgetDollars) {
        payload.lifetime_budget_dollars = parseFloat(budgetDollars);
      }
      const { data, error } = await supabase.functions.invoke("admin-meta-duplicate-adset", { body: payload });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Duplicate failed");
      toast({
        title: "Ad set duplicated",
        description: `New ad set ID: ${data.adset_id}${data.warning ? ` (warning: ${data.warning})` : ""}`,
      });
      onDuplicated();
    } catch (err) {
      toast({
        title: "Duplicate failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={source !== null} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-md font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">Duplicate ad set</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Creates a new PAUSED ad set with the same campaign, optimization,
            targeting, and pixel as the source. Ads from the source are NOT
            copied. Override name and (optionally) budget below.
          </DialogDescription>
        </DialogHeader>
        {source && (
          <div className="space-y-3">
            <div className="text-xs text-muted-ink">
              Source: <span className="text-deepblue font-medium">{source.name}</span>
            </div>
            <div>
              <label className="text-xs font-medium text-deepblue">New name</label>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                className="mt-1"
                disabled={submitting}
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Budget</label>
                <Select value={budgetType} onValueChange={(v) => setBudgetType(v as typeof budgetType)} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="keep">Keep source budget</SelectItem>
                    <SelectItem value="daily">Override: daily</SelectItem>
                    <SelectItem value="lifetime">Override: lifetime</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Amount (USD)</label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={budgetDollars}
                  onChange={(e) => setBudgetDollars(e.target.value)}
                  className="mt-1"
                  disabled={submitting || budgetType === "keep"}
                />
              </div>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={submitting || !newName.trim()}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
            Duplicate
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// EditAdSetDialog — preloads ad set state via admin-meta-get-adset and
// patches via admin-meta-edit-adset. Optimization goal / parent campaign /
// pixel are deliberately read-only here (changing those is not supported).
// ============================================================================

interface EditAdSetDialogProps {
  adsetId: string | null;
  onClose: () => void;
}

function EditAdSetDialog({ adsetId, onClose }: EditAdSetDialogProps) {
  const { toast } = useToast();
  const [audiences, setAudiences] = useState<MetaCustomAudienceOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [name, setName] = useState("");
  const [statusActive, setStatusActive] = useState(false);
  const [budgetType, setBudgetType] = useState<"daily" | "lifetime" | "none">("daily");
  const [budgetDollars, setBudgetDollars] = useState<string>("");
  const [startTime, setStartTime] = useState<string>("");
  const [endTime, setEndTime] = useState<string>("");
  const [ageMin, setAgeMin] = useState<number>(18);
  const [ageMax, setAgeMax] = useState<number>(65);
  const [countries, setCountries] = useState<string>("US");
  const [zips, setZips] = useState<string>("");
  const [includedAudienceIds, setIncludedAudienceIds] = useState<string[]>([]);
  const [excludedAudienceIds, setExcludedAudienceIds] = useState<string[]>([]);
  const [optimizationGoal, setOptimizationGoal] = useState<string>("");
  const [campaignName, setCampaignName] = useState<string>("");

  const open = adsetId !== null;

  // Load existing state.
  useEffect(() => {
    if (!adsetId) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      try {
        const [adsetResp, audiencesResp] = await Promise.all([
          supabase.functions.invoke("admin-meta-get-adset", { body: { adset_id: adsetId } }),
          supabase.functions.invoke("admin-meta-list-custom-audiences", { body: {} }),
        ]);
        if (cancelled) return;
        if (adsetResp.error) throw adsetResp.error;
        if (!adsetResp.data?.success) throw new Error(adsetResp.data?.error || "Failed to load ad set");
        const a = adsetResp.data.adset as Record<string, unknown>;
        setName((a.name as string) ?? "");
        setStatusActive(a.effective_status === "ACTIVE" || a.status === "ACTIVE");
        const dailyCents = a.daily_budget as number | undefined;
        const lifetimeCents = a.lifetime_budget as number | undefined;
        if (typeof dailyCents === "number" && dailyCents > 0) {
          setBudgetType("daily");
          setBudgetDollars(String(dailyCents / 100));
        } else if (typeof lifetimeCents === "number" && lifetimeCents > 0) {
          setBudgetType("lifetime");
          setBudgetDollars(String(lifetimeCents / 100));
        } else {
          // Some ad sets inherit budget from campaign (CBO). Don't force a budget edit.
          setBudgetType("none");
          setBudgetDollars("");
        }
        setStartTime(typeof a.start_time === "string" ? (a.start_time as string).slice(0, 16) : "");
        setEndTime(typeof a.end_time === "string" ? (a.end_time as string).slice(0, 16) : "");
        const targeting = (a.targeting ?? {}) as Record<string, unknown>;
        setAgeMin(typeof targeting.age_min === "number" ? targeting.age_min : 18);
        setAgeMax(typeof targeting.age_max === "number" ? targeting.age_max : 65);
        const geo = (targeting.geo_locations ?? {}) as Record<string, unknown>;
        const cs = Array.isArray(geo.countries) ? (geo.countries as string[]) : ["US"];
        setCountries(cs.join(", "));
        const zipsArr = Array.isArray(geo.zips) ? (geo.zips as Array<{ key?: string }>) : [];
        setZips(zipsArr.map((z) => (z.key ?? "").split(":").pop() ?? "").filter(Boolean).join(", "));
        const incl = Array.isArray(targeting.custom_audiences) ? (targeting.custom_audiences as Array<{ id: string }>) : [];
        const excl = Array.isArray(targeting.excluded_custom_audiences) ? (targeting.excluded_custom_audiences as Array<{ id: string }>) : [];
        setIncludedAudienceIds(incl.map((x) => x.id));
        setExcludedAudienceIds(excl.map((x) => x.id));
        setOptimizationGoal(typeof a.optimization_goal === "string" ? (a.optimization_goal as string) : "");
        const camp = a.campaign as Record<string, unknown> | undefined;
        setCampaignName(camp && typeof camp.name === "string" ? (camp.name as string) : "");

        if (audiencesResp.data?.success) setAudiences(audiencesResp.data.audiences || []);
      } catch (err) {
        toast({
          title: "Failed to load ad set",
          description: err instanceof Error ? err.message : String(err),
          variant: "destructive",
        });
        onClose();
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [adsetId, toast, onClose]);

  const handleSubmit = async () => {
    if (!adsetId) return;
    if (!name.trim()) {
      toast({ title: "Name required", variant: "destructive" });
      return;
    }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        adset_id: adsetId,
        name: name.trim(),
        status: statusActive ? "ACTIVE" : "PAUSED",
        age_min: ageMin,
        age_max: ageMax,
        countries: countries.split(",").map((c) => c.trim().toUpperCase()).filter(Boolean),
        zips: zips.split(",").map((z) => z.trim()).filter(Boolean),
        custom_audience_ids: includedAudienceIds,
        excluded_custom_audience_ids: excludedAudienceIds,
      };
      if (budgetType === "daily" && budgetDollars) {
        payload.daily_budget_dollars = parseFloat(budgetDollars);
      } else if (budgetType === "lifetime" && budgetDollars) {
        payload.lifetime_budget_dollars = parseFloat(budgetDollars);
      }
      if (startTime) payload.start_time = new Date(startTime).toISOString();
      if (endTime) payload.end_time = new Date(endTime).toISOString();

      const { data, error } = await supabase.functions.invoke("admin-meta-edit-adset", { body: payload });
      if (error) throw error;
      if (!data?.success) throw new Error(data?.error || "Edit failed");
      toast({ title: "Ad set updated", description: `Changed: ${(data.fields_updated || []).join(", ")}` });
      onClose();
    } catch (err) {
      toast({
        title: "Edit failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onClose(); }}>
      <DialogContent className="sm:max-w-2xl max-h-[90vh] overflow-y-auto font-jakarta">
        <DialogHeader>
          <DialogTitle className="text-deepblue">Edit ad set</DialogTitle>
          <DialogDescription className="text-muted-ink">
            Editable: name, status, budget, schedule, targeting. Read-only:
            optimization goal, parent campaign, pixel + standard event
            (changing those resets learning).
          </DialogDescription>
        </DialogHeader>
        {loading ? (
          <div className="text-xs text-muted-ink inline-flex items-center gap-1.5 py-4">
            <Loader2 className="h-3 w-3 animate-spin" /> Loading current values…
          </div>
        ) : (
          <div className="space-y-4">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Name</label>
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-ink">Campaign (read-only)</label>
                <Input value={campaignName} className="mt-1" disabled />
              </div>
              <div>
                <label className="text-xs font-medium text-muted-ink">Optimization goal (read-only)</label>
                <Input value={optimizationGoal} className="mt-1" disabled />
              </div>
              <label className="flex items-center gap-2 text-xs text-deepblue mt-6">
                <input
                  type="checkbox"
                  checked={statusActive}
                  onChange={(e) => setStatusActive(e.target.checked)}
                  disabled={submitting}
                />
                Status: ACTIVE (uncheck to PAUSE)
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Budget type</label>
                <Select value={budgetType} onValueChange={(v) => setBudgetType(v as typeof budgetType)} disabled={submitting}>
                  <SelectTrigger className="mt-1"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="daily">Daily</SelectItem>
                    <SelectItem value="lifetime">Lifetime</SelectItem>
                    <SelectItem value="none">Inherits from campaign</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Amount (USD)</label>
                <Input
                  type="number"
                  min="1"
                  step="0.01"
                  value={budgetDollars}
                  onChange={(e) => setBudgetDollars(e.target.value)}
                  className="mt-1"
                  disabled={submitting || budgetType === "none"}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Start time</label>
                <Input
                  type="datetime-local"
                  value={startTime}
                  onChange={(e) => setStartTime(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div className="md:col-span-3">
                <label className="text-xs font-medium text-deepblue">End time (required for lifetime budget)</label>
                <Input
                  type="datetime-local"
                  value={endTime}
                  onChange={(e) => setEndTime(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">Age min</label>
                <Input
                  type="number" min="18" max="65"
                  value={ageMin}
                  onChange={(e) => setAgeMin(parseInt(e.target.value, 10) || 18)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Age max</label>
                <Input
                  type="number" min="18" max="65"
                  value={ageMax}
                  onChange={(e) => setAgeMax(parseInt(e.target.value, 10) || 65)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">Countries (codes)</label>
                <Input
                  value={countries}
                  onChange={(e) => setCountries(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
              <div className="md:col-span-3">
                <label className="text-xs font-medium text-deepblue">ZIPs (comma-sep)</label>
                <Input
                  value={zips}
                  onChange={(e) => setZips(e.target.value)}
                  className="mt-1"
                  disabled={submitting}
                />
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              <div>
                <label className="text-xs font-medium text-deepblue">
                  Include custom audiences ({includedAudienceIds.length})
                </label>
                <div className="mt-1 max-h-[140px] overflow-y-auto rounded-md border border-line-1 p-2 space-y-1">
                  {audiences.length === 0 ? (
                    <div className="text-xs text-muted-ink">No custom audiences.</div>
                  ) : audiences.map((a) => (
                    <label key={a.id} className={`flex items-center gap-2 text-xs ${a.is_ready ? "" : "text-muted-ink"}`}>
                      <input
                        type="checkbox"
                        checked={includedAudienceIds.includes(a.id)}
                        onChange={(e) => {
                          setIncludedAudienceIds((prev) =>
                            e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id),
                          );
                          if (e.target.checked) {
                            setExcludedAudienceIds((prev) => prev.filter((x) => x !== a.id));
                          }
                        }}
                        disabled={submitting}
                      />
                      <span className="truncate" title={a.name}>{a.name}</span>
                    </label>
                  ))}
                </div>
              </div>
              <div>
                <label className="text-xs font-medium text-deepblue">
                  Exclude custom audiences ({excludedAudienceIds.length})
                </label>
                <div className="mt-1 max-h-[140px] overflow-y-auto rounded-md border border-line-1 p-2 space-y-1">
                  {audiences.length === 0 ? (
                    <div className="text-xs text-muted-ink">No custom audiences.</div>
                  ) : audiences.map((a) => (
                    <label key={a.id} className={`flex items-center gap-2 text-xs ${a.is_ready ? "" : "text-muted-ink"}`}>
                      <input
                        type="checkbox"
                        checked={excludedAudienceIds.includes(a.id)}
                        onChange={(e) => {
                          setExcludedAudienceIds((prev) =>
                            e.target.checked ? [...prev, a.id] : prev.filter((x) => x !== a.id),
                          );
                          if (e.target.checked) {
                            setIncludedAudienceIds((prev) => prev.filter((x) => x !== a.id));
                          }
                        }}
                        disabled={submitting}
                      />
                      <span className="truncate" title={a.name}>{a.name}</span>
                    </label>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={submitting || loading}>
            {submitting ? <Loader2 className="h-3 w-3 mr-1.5 animate-spin" /> : null}
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ============================================================================
// PerformanceTab — extracted from the old AdminAds body
// ============================================================================

function PerformanceTab() {
  const { user } = useAuth();
  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("spend_7d");
  const [sortDir, setSortDir] = useState<SortDir>("desc");
  const [isPulling, setIsPulling] = useState(false);
  const [pullRange, setPullRange] = useState<MetaDateRange>("last_7_days");
  // Custom range defaults: last 3 days through today (covers the "2 days ago
  // through now" ask). Only used when pullRange === "custom".
  const [customSince, setCustomSince] = useState<string>(() => daysAgoIso(2));
  const [customUntil, setCustomUntil] = useState<string>(() => todayIso());

  // Resolve the active range to explicit YYYY-MM-DD dates so GA4 and Meta
  // are querying the same window. Both data sources are now parameterized
  // (Meta via the get_ad_performance_signals function, GA4 via the
  // ad_backlog_performance query type), so swapping the dropdown re-keys
  // both queries and the row list reflects only ads that actually ran in
  // the selected window — paused ads with no activity in the range drop
  // out instead of lingering from earlier days.
  const ga4Range = useMemo<AdBacklogPerformanceRange>(() => {
    const today = todayIso();
    const yesterday = daysAgoIso(1);
    switch (pullRange) {
      case "today":
        return { since: today, until: today };
      case "yesterday":
        return { since: yesterday, until: yesterday };
      case "last_30_days":
        return { since: daysAgoIso(30), until: today };
      case "last_90_days":
        return { since: daysAgoIso(90), until: today };
      case "maximum":
        // Meta's "maximum" = max available per ad account (~37 months). GA4
        // standard property caps at 14 months — query the full 14-month
        // window; that's as far back as landing data exists anyway.
        return { since: daysAgoIso(425), until: today };
      case "custom":
        if (customSince && customUntil && customSince <= customUntil) {
          return { since: customSince, until: customUntil };
        }
        return { days: 7 };
      case "last_7_days":
      default:
        return { since: daysAgoIso(7), until: today };
    }
  }, [pullRange, customSince, customUntil]);

  const ga4Landing = useAdBacklogPerformance(ga4Range);
  const launchedMap = useLaunchedAdBacklogMap();

  // Human-readable label for the active range — drives the column header so
  // the admin can see at a glance which window the GA4 numbers represent.
  const ga4RangeLabel = useMemo(() => {
    switch (pullRange) {
      case "today": return "Today";
      case "yesterday": return "Yesterday";
      case "last_7_days": return "7d";
      case "last_30_days": return "30d";
      case "last_90_days": return "90d";
      case "maximum": return "Max";
      case "custom":
        return customSince && customUntil ? `${customSince}→${customUntil}` : "Custom";
    }
  }, [pullRange, customSince, customUntil]);

  // Per-tenant connection. When the admin has gone through Connect Meta Ads,
  // we scope the dashboard to their connected ad account. When they haven't,
  // we pass null and the RPC returns everything (preserves cron / single-
  // tenant behavior — so jonathan's pre-OAuth experience keeps working).
  const ads = useFacebookAdsSDK();
  const isAdsConnected = ads.isConnected && !!ads.primaryAdAccountId;

  // Pull the perf data for the same window the GA4 metrics are queried over
  // so the table is internally consistent (e.g., "today" shows only today's
  // ads with today's spend + today's landing-page metrics).
  const perf = useAdPerformance(
    ga4Range.since,
    ga4Range.until,
    ads.primaryAdAccountId ?? null,
  );
  const lastPull = useLastInsightsPull();
  const lastRecsRun = useLastRecsRun();
  const overview = useLatestOverview();

  // Recommendation filter toggles.
  const [recsActive, setRecsActive] = useState(true);
  const [recsShowDismissed, setRecsShowDismissed] = useState(false);
  const [recsShowActedOn, setRecsShowActedOn] = useState(false);

  const recFilters = useMemo<RecFilters>(
    () => ({
      showDismissed: recsShowDismissed,
      showActedOn: recsShowActedOn,
    }),
    [recsShowDismissed, recsShowActedOn],
  );

  const recs = useRecommendations(recFilters);

  // "Active" toggle filters in-memory: when off, hide items that are neither
  // dismissed nor acted-on (only makes sense when one of the other toggles is on).
  const visibleRecs = useMemo(() => {
    const all = recs.data ?? [];
    if (recsActive) return all;
    return all.filter((r) => r.dismissed_at !== null || r.acted_on_at !== null);
  }, [recs.data, recsActive]);

  // Build a lookup map so recommendations can show ad/campaign names.
  const perfMap = useMemo(() => {
    const m = new Map<string, AdPerformanceRow>();
    for (const row of perf.data ?? []) m.set(row.ad_id, row);
    return m;
  }, [perf.data]);

  // Parent ad IDs for scale-flagged recs — drives the variants panel.
  const scaleAdIds = useMemo(() => {
    const ids = new Set<string>();
    for (const r of visibleRecs) {
      if (r.action === "scale") ids.add(r.ad_id);
    }
    return Array.from(ids);
  }, [visibleRecs]);

  const variants = useVariants(scaleAdIds);

  const pauseActivate = usePauseActivateMutation();
  const dismiss = useDismissMutation();
  const regenerate = useRegenerateMutation();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // "Add to backlog" — inserts a planned ad_backlog row from the variant
  // proposal and flips ad_variant_proposals.used so it drops out of the list.
  // Mirrors addVariantToBacklog in BacklogTab so both surfaces produce
  // identically-shaped rows (script merged from hook+body, source='variant',
  // status/generation_status='planned', 9:16, variant_proposal_id linked).
  const addVariantFromPerf = useMutation({
    mutationFn: async (v: VariantProposal): Promise<void> => {
      if (!user) throw new Error("Not signed in");
      const parentName = perfMap.get(v.parent_ad_id)?.ad_name ?? v.parent_ad_id;
      const title = `[Variant] ${v.angle ?? "variant"} for ${parentName}`;
      const script = [v.proposed_hook, v.proposed_body]
        .map((s) => (s ?? "").trim())
        .filter(Boolean)
        .join(" ");
      const { error: insertErr } = await supabase.from("ad_backlog").insert({
        title,
        lipsync_script: script || null,
        cta_text: v.proposed_cta,
        brief: v.rationale,
        creative_spec: `Scene concept: ${v.angle ?? "variant"}`,
        source: "variant",
        variant_proposal_id: v.id,
        generation_status: "planned",
        status: "planned",
        aspect_ratio: "9:16",
        user_id: user.id,
      });
      if (insertErr) throw insertErr;
      const { error: updateErr } = await supabase
        .from("ad_variant_proposals")
        .update({ used: true })
        .eq("id", v.id);
      if (updateErr) throw updateErr;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.variants });
      queryClient.invalidateQueries({ queryKey: ["admin-ads", "variants"] });
      toast({ title: "Added to backlog" });
    },
    onError: (err: unknown) => {
      toast({
        title: "Add failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const handleCopyVariant = (v: VariantProposal) => {
    addVariantFromPerf.mutate(v);
  };

  // TODO: wire mark-used once an endpoint exists that flips the variant
  // proposal's status to 'used' and hides it from the backlog. For now the
  // button is a no-op with a clear toast so the admin isn't left guessing.
  const handleMarkUsedVariant = (_v: VariantProposal) => {
    toast({ title: "Not wired yet" });
  };

  const handleRegenerate = () => {
    // Forward the active date selection to the edge function. Mirrors the
    // shape handleRefresh uses for meta-pull-insights so both buttons honor
    // the same selector. Custom range goes via since/until; presets go via
    // date_range. Invalid custom range is short-circuited by the disabled
    // state on the button so we don't need to re-validate here.
    if (pullRange === "custom") {
      regenerate.mutate({ since: customSince, until: customUntil });
    } else {
      regenerate.mutate({ date_range: pullRange });
    }
  };

  const customRangeInvalid =
    pullRange === "custom" && (!customSince || !customUntil || customSince > customUntil);

  // Refresh pulls fresh Meta insights (force_refresh bypasses the "already
  // completed today" gate) and then refetches the local views. Falls back to
  // refetching local data if the Meta pull fails so the user still gets a
  // responsive button.
  const handleRefresh = async () => {
    if (isPulling || customRangeInvalid) return;
    setIsPulling(true);
    try {
      const body: Record<string, unknown> = { force_refresh: true };
      if (pullRange === "custom") {
        body.since = customSince;
        body.until = customUntil;
      } else {
        body.date_range = pullRange;
      }
      const { data, error } = await supabase.functions.invoke("meta-pull-insights", { body });
      if (error) throw error;
      const rows = typeof data?.row_count === "number" ? data.row_count : null;
      const rangeLabel = pullRange === "custom"
        ? `${customSince} → ${customUntil}`
        : META_DATE_RANGES.find((r) => r.value === pullRange)?.label ?? pullRange;
      toast({
        title: "Meta insights refreshed",
        description: rows === null
          ? `Fetched ${rangeLabel} from Meta.`
          : `Pulled ${rows} row${rows === 1 ? "" : "s"} (${rangeLabel}).`,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : "Unknown error";
      toast({
        title: "Meta pull failed",
        description: `${msg} — showing locally cached data.`,
        variant: "destructive",
      });
    } finally {
      await Promise.all([perf.refetch(), lastPull.refetch()]);
      setIsPulling(false);
    }
  };

  // After the user connects Meta Ads for the first time, kick off a Meta
  // pull so the dashboard populates without them having to click Refresh.
  // We only fire it once per primaryAdAccountId via a ref so swapping
  // accounts retriggers, but staying on the same account doesn't loop.
  const lastAutoPulledAccountRef = useRef<string | null>(null);
  useEffect(() => {
    if (!isAdsConnected) return;
    if (!ads.primaryAdAccountId) return;
    if (lastAutoPulledAccountRef.current === ads.primaryAdAccountId) return;
    lastAutoPulledAccountRef.current = ads.primaryAdAccountId;
    void handleRefresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isAdsConnected, ads.primaryAdAccountId]);

  const filteredSorted = useMemo(() => {
    const rows = perf.data ?? [];
    const q = search.trim().toLowerCase();
    const filtered = q
      ? rows.filter((r) => {
          const hay = `${r.ad_name ?? ""}\n${r.campaign_name ?? ""}\n${r.ad_set_name ?? ""}`.toLowerCase();
          return hay.includes(q);
        })
      : rows.slice();

    const getSortValue = (r: AdPerformanceRow): number | string => {
      switch (sortKey) {
        case "ad_name":
          return (r.ad_name ?? "").toLowerCase();
        case "campaign_name":
          return (r.campaign_name ?? "").toLowerCase();
        case "ad_set_name":
          return (r.ad_set_name ?? "").toLowerCase();
        case "spend_7d":
          return r.spend_7d ?? -Infinity;
        case "ctr_7d":
          return r.ctr_7d ?? -Infinity;
        case "hook_retention_7d":
          return r.hook_retention_7d ?? -Infinity;
        case "avg_frequency_7d":
          return r.avg_frequency_7d ?? -Infinity;
        case "days_with_data":
          return r.days_with_data ?? -Infinity;
        case "status":
          return statusHint(r);
        default:
          return 0;
      }
    };

    filtered.sort((a, b) => {
      const av = getSortValue(a);
      const bv = getSortValue(b);
      let cmp: number;
      if (typeof av === "number" && typeof bv === "number") {
        cmp = av - bv;
      } else {
        cmp = String(av).localeCompare(String(bv));
      }
      return sortDir === "asc" ? cmp : -cmp;
    });

    return filtered;
  }, [perf.data, search, sortKey, sortDir]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir(key === "ad_name" || key === "campaign_name" || key === "ad_set_name" ? "asc" : "desc");
    }
  };

  const SortIcon = ({ col }: { col: SortKey }) => {
    if (sortKey !== col) return <ArrowUpDown className="inline h-3 w-3 ml-1 opacity-40" />;
    return sortDir === "asc" ? (
      <ArrowUp className="inline h-3 w-3 ml-1" />
    ) : (
      <ArrowDown className="inline h-3 w-3 ml-1" />
    );
  };

  // Keyboard-accessible sortable column header.
  const SortableHead = ({
    col,
    label,
    align = "left",
  }: {
    col: SortKey;
    label: string;
    align?: "left" | "right";
  }) => {
    const ariaSort = sortKey === col ? (sortDir === "asc" ? "ascending" : "descending") : "none";
    return (
      <TableHead
        className={`p-0 ${align === "right" ? "text-right" : ""}`}
        aria-sort={ariaSort}
      >
        <button
          type="button"
          onClick={() => toggleSort(col)}
          className={`w-full select-none text-[11px] font-bold uppercase tracking-[0.06em] text-muted-ink hover:text-deepblue focus:outline-none focus:ring-2 focus:ring-magenta-600/30 rounded px-3 py-2.5 ${align === "right" ? "text-right" : "text-left"}`}
        >
          {label} <SortIcon col={col} />
        </button>
      </TableHead>
    );
  };

  const lastRunIso = lastPull.data?.completed_at ?? lastPull.data?.started_at ?? null;
  const stale = isStale(lastRunIso);
  const rowCount = lastPull.data?.row_count ?? null;

  return (
    <div className="space-y-6">
      {/* Meta Ads connection — only authorized users see this panel since
          /ads is gated by is_ads_authorized (allowlist OR studio tier).
          Regular users connecting autopilot via useFacebookSDK never see
          ads_read/ads_management because the autopilot scope list is
          unchanged. */}
      <MetaAdsConnectionPanel />

      {!isAdsConnected ? (
        <CardV2 pad className="text-center py-12">
          <div className="text-[11px] font-bold tracking-[0.1em] uppercase text-magenta mb-2">
            Get started
          </div>
          <h3 className="m-0 text-[18px] font-bold text-deepblue tracking-[-0.01em] mb-2">
            Connect a Meta ad account to load your dashboard
          </h3>
          <p className="text-[13px] text-muted-ink leading-[1.6] max-w-[480px] mx-auto">
            Click "Connect Meta Ads" above to grant FaceFwd access to your
            ad account. Once connected, your insights, recommendations, and
            campaign management tools all populate here.
          </p>
        </CardV2>
      ) : (
      <>

      {/* Header strip — Meta pull status + range picker. On mobile the
          status line stacks above the controls row (status reads clearest
          when not squeezed); md+ collapses to a single row. */}
      <div className="rounded-[12px] border border-line-1 bg-white px-4 py-3 flex flex-col md:flex-row md:items-center md:justify-between gap-3 shadow-[0_1px_2px_rgba(13,37,87,0.03)]">
        <div className="text-sm flex items-center gap-2 flex-wrap">
          {lastPull.isLoading ? (
            <span className="text-muted-ink inline-flex items-center gap-2">
              <Loader2 className="h-3 w-3 animate-spin" /> Loading last pull…
            </span>
          ) : lastPull.isError ? (
            <span className="text-red-500 inline-flex items-center gap-2">
              <AlertTriangle className="h-4 w-4" /> Failed to load cron status
            </span>
          ) : !lastPull.data ? (
            <span className="text-amber-600 inline-flex items-center gap-2">
              <AlertTriangle className="h-4 w-4" /> No insights pull has ever run.
            </span>
          ) : (
            <>
              <span className={stale ? "text-red-500 font-medium inline-flex items-center gap-2" : "text-deepblue inline-flex items-center gap-1.5"}>
                {stale && <AlertTriangle className="h-4 w-4" />}
                Last pull: {relativeTime(lastRunIso)}
              </span>
              <span className="text-muted-ink">
                · {rowCount === null ? "—" : rowCount} row{rowCount === 1 ? "" : "s"}
                {rowCount === 0 && " (0 rows — ad account may be idle)"}
              </span>
              {lastPull.data.error_text && (
                <span className="text-red-500 text-xs truncate max-w-[320px]">· {lastPull.data.error_text}</span>
              )}
            </>
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <Select
            value={pullRange}
            onValueChange={(v) => setPullRange(v as MetaDateRange)}
            disabled={isPulling}
          >
            <SelectTrigger className="h-9 w-[140px] text-xs min-h-[40px] sm:min-h-0 sm:h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {META_DATE_RANGES.map((r) => (
                <SelectItem key={r.value} value={r.value} className="text-xs">
                  {r.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {pullRange === "custom" && (
            <>
              <input
                type="date"
                value={customSince}
                max={customUntil || todayIso()}
                onChange={(e) => setCustomSince(e.target.value)}
                disabled={isPulling}
                className="h-10 sm:h-8 rounded-md border border-line-1 bg-white px-2 text-xs min-w-[120px]"
                aria-label="From date"
              />
              <span className="text-xs text-muted-ink">→</span>
              <input
                type="date"
                value={customUntil}
                min={customSince || undefined}
                max={todayIso()}
                onChange={(e) => setCustomUntil(e.target.value)}
                disabled={isPulling}
                className="h-10 sm:h-8 rounded-md border border-line-1 bg-white px-2 text-xs min-w-[120px]"
                aria-label="To date"
              />
            </>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={handleRefresh}
            disabled={isPulling || perf.isFetching || lastPull.isFetching || customRangeInvalid}
            title={customRangeInvalid ? "Set valid from/to dates (to ≥ from)" : undefined}
            className="min-h-[40px] sm:min-h-0 flex-1 sm:flex-initial"
          >
            <RefreshCw className={`h-3.5 w-3.5 mr-2 ${isPulling || perf.isFetching ? "animate-spin" : ""}`} />
            {isPulling ? "Pulling from Meta…" : "Refresh"}
          </Button>
        </div>
      </div>

      {/* Account-level overview — Claude's narrative read of the whole account.
          Light-card treatment + magenta accent to match the autopilot "Proof"
          panel visual language. */}
      {overview.data && (
        <div className="rounded-[12px] border border-line-1 bg-white px-4 py-3 space-y-2 shadow-[0_1px_2px_rgba(13,37,87,0.03)]">
          <div className="flex items-center gap-2 text-xs text-muted-ink">
            <Sparkles className="h-3.5 w-3.5 text-magenta" />
            <span className="font-semibold text-deepblue">Account overview</span>
            <span>·</span>
            <span>{relativeTime(overview.data.generated_at)}</span>
            {typeof overview.data.signals_row_count === "number" && (
              <>
                <span>·</span>
                <span>{overview.data.signals_row_count} ad{overview.data.signals_row_count === 1 ? "" : "s"} analyzed</span>
              </>
            )}
          </div>
          <p className="text-sm text-deepblue/90 whitespace-pre-wrap leading-[1.5]">
            {overview.data.overview_text}
          </p>
        </div>
      )}

      {/* Recommendations */}
      {renderRecommendationsSection({
        recsQuery: recs,
        visibleRecs,
        recsActive,
        setRecsActive,
        recsShowDismissed,
        setRecsShowDismissed,
        recsShowActedOn,
        setRecsShowActedOn,
        perfMap,
        pauseActivate,
        dismiss,
        regenerate,
        handleRegenerate,
        lastRunIso,
        lastRecsRun: lastRecsRun.data ?? null,
      })}

      {/* Variant proposals */}
      {renderVariantsSection({
        variants: variants.data ?? [],
        perfMap,
        scaleAdIds,
        onCopy: handleCopyVariant,
        onMarkUsed: handleMarkUsedVariant,
        busyVariantId:
          addVariantFromPerf.isPending && addVariantFromPerf.variables
            ? addVariantFromPerf.variables.id
            : null,
      })}

      {/* Search */}
      <div className="flex items-center gap-2">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter by ad, campaign, or ad set name…"
            className="pl-9 pr-9"
          />
          {search && (
            <button
              onClick={() => setSearch("")}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
              aria-label="Clear search"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
        {search && (
          <span className="text-xs text-muted-foreground">
            {filteredSorted.length} match{filteredSorted.length === 1 ? "" : "es"}
          </span>
        )}
      </div>

      {/* Error state */}
      {perf.isError && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-red-400">
            <AlertTriangle className="h-4 w-4" />
            <span className="text-sm font-medium">Failed to load ad performance data.</span>
          </div>
          <Button size="sm" variant="outline" onClick={() => perf.refetch()}>
            <RefreshCw className="h-3.5 w-3.5 mr-2" /> Retry
          </Button>
        </div>
      )}

      {/* Loading */}
      {perf.isLoading && !perf.isError && (
        <div className="rounded-lg border border-border bg-card flex items-center justify-center p-16">
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
        </div>
      )}

      {/* Empty state */}
      {!perf.isLoading && !perf.isError && (perf.data?.length ?? 0) === 0 && (
        <div className="rounded-[12px] border border-line-1 bg-white p-12 text-center space-y-3 shadow-[0_1px_2px_rgba(13,37,87,0.03)]">
          <BarChart3 className="h-10 w-10 mx-auto text-muted-ink" />
          <h2 className="text-[17px] font-bold text-deepblue tracking-[-0.01em]">No insights yet.</h2>
          <p className="text-sm text-muted-ink max-w-md mx-auto leading-[1.5]">
            Your daily pull runs at 6 AM ET. Launch ads from the Meta Ads Manager or the{" "}
            <code className="text-xs bg-canvas-2 px-1 py-0.5 rounded text-deepblue">/ads</code> Backlog tab,
            and metrics will appear here within 24 hours.
          </p>
        </div>
      )}

      {/* Table */}
      {!perf.isLoading && !perf.isError && (perf.data?.length ?? 0) > 0 && (
        <div className="rounded-[12px] border border-line-1 bg-white overflow-hidden shadow-[0_1px_2px_rgba(13,37,87,0.03)]">
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow className="border-b border-line-1 bg-canvas-1/40">
                  <SortableHead col="ad_name" label="Ad name" />
                  <SortableHead col="campaign_name" label="Campaign" />
                  <SortableHead col="ad_set_name" label="Ad set" />
                  <SortableHead col="spend_7d" label="Spend (7d)" align="right" />
                  <SortableHead col="ctr_7d" label="CTR %" align="right" />
                  <SortableHead col="hook_retention_7d" label="Hook ret %" align="right" />
                  <SortableHead col="avg_frequency_7d" label="Frequency" align="right" />
                  <SortableHead col="days_with_data" label="Days" align="right" />
                  <TableHead className="w-[300px]">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="cursor-help underline decoration-dotted underline-offset-2 text-[11px] font-bold uppercase tracking-[0.06em] text-muted-ink">
                          Funnel (7d)
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[300px]">
                        <div className="text-xs space-y-1">
                          <div className="font-semibold">Full funnel, per ad (7d)</div>
                          <div className="text-muted-foreground leading-snug">
                            Landing page view → view content → start trial → lead
                            → purchase, with the step-to-step conversion rate.
                            Note: StartTrial fires as a CUSTOM pixel event for
                            FaceFWD, so it's read from fb_pixel_custom (the
                            standard StartTrial event records 0).
                          </div>
                        </div>
                      </TooltipContent>
                    </Tooltip>
                  </TableHead>
                  <TableHead className="w-[170px]">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <span className="cursor-help underline decoration-dotted underline-offset-2">
                          Landing ({ga4RangeLabel})
                        </span>
                      </TooltipTrigger>
                      <TooltipContent className="max-w-[260px]">
                        <div className="text-xs">
                          <div className="font-semibold mb-1">GA4 landing-page</div>
                          <div className="text-muted-foreground">
                            Visits and avg engagement for the same date range
                            as the Meta pull ({ga4RangeLabel}). Compare with
                            CTR/hook ret to see whether clicks are engaging
                            or bouncing on the landing page.
                          </div>
                        </div>
                      </TooltipContent>
                    </Tooltip>
                  </TableHead>
                  <SortableHead col="status" label="Status hint" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredSorted.map((r) => {
                  const hint = statusHint(r);
                  // Prefer backlog_id from the pull (URL-derived; resilient to
                  // Meta UI duplications). Fall back to the launched_ad_id map
                  // for legacy rows pulled before this change rolled out — the
                  // next meta-pull will populate backlog_id and the fallback
                  // becomes dead code.
                  const backlogId = r.backlog_id ?? launchedMap.data?.get(r.ad_id) ?? null;
                  const ga4Row = backlogId != null ? ga4Landing.data?.get(backlogId) : undefined;
                  return (
                    <TableRow key={r.ad_id} className="border-b border-line-1 hover:bg-canvas-1/50 transition-colors">
                      <TableCell className="font-semibold text-deepblue max-w-[260px] truncate" title={r.ad_name ?? ""}>
                        {r.ad_name ?? <span className="text-muted-ink">—</span>}
                      </TableCell>
                      <TableCell
                        className="text-muted-ink text-sm max-w-[200px] truncate"
                        title={r.campaign_name ?? ""}
                      >
                        {r.campaign_name ?? "—"}
                      </TableCell>
                      <TableCell
                        className="text-muted-ink text-sm max-w-[200px] truncate"
                        title={r.ad_set_name ?? ""}
                      >
                        {r.ad_set_name ?? "—"}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {formatCurrency(r.spend_7d)}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono text-sm ${ctrColor(r.ctr_7d, r.target_ctr_pct)}`}
                      >
                        {formatPct(r.ctr_7d)}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono text-sm ${hookColor(
                          r.hook_retention_7d,
                          r.target_hook_retention_pct,
                        )}`}
                      >
                        {formatPct(r.hook_retention_7d)}
                      </TableCell>
                      <TableCell
                        className={`text-right font-mono text-sm ${frequencyColor(
                          r.avg_frequency_7d,
                          r.target_frequency_max,
                        )}`}
                      >
                        {formatNumber(r.avg_frequency_7d)}
                      </TableCell>
                      <TableCell className="text-right font-mono text-sm">
                        {formatInt(r.days_with_data)}
                      </TableCell>
                      <TableCell>
                        <FunnelCell row={r} />
                      </TableCell>
                      <TableCell>
                        {backlogId != null ? (
                          <PerfCell
                            adId={backlogId}
                            perf={ga4Row}
                            loading={ga4Landing.isLoading || launchedMap.isLoading}
                            isLive
                          />
                        ) : (
                          <span className="text-xs text-muted-foreground" title="Not launched from the backlog — no ?ad_id= to match on">
                            —
                          </span>
                        )}
                      </TableCell>
                      <TableCell>
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium border ${statusClasses(
                            hint,
                          )}`}
                        >
                          {hint}
                        </span>
                      </TableCell>
                    </TableRow>
                  );
                })}
                {filteredSorted.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={11} className="text-center text-muted-ink py-8">
                      No ads match your filter.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      )}
      </>
      )}
    </div>
  );
}

// ============================================================================
// BacklogTable — flat sortable table view of all backlog rows
// ============================================================================

type BacklogAudienceKey =
  | "realtors"
  | "therapists"
  | "execcoaches"
  | "recruiters"
  | "other";

type BacklogAngleKey =
  | "pain"
  | "outcome"
  | "social_proof"
  | "curiosity"
  | "reveal"
  | "none";

type BacklogTableSortKey =
  | "title"
  | "audience"
  | "angle"
  | "generation"
  | "launch";

type BacklogTableStatusFilter =
  | "all"
  | "planned"
  | "in_process"
  | "completed"
  | "live"
  | "failed";

type BacklogTableAudienceFilter = "all" | BacklogAudienceKey;
type BacklogTableFormatFilter = "all" | "video" | "static_image";

function classifyAudience(raw: string | null): BacklogAudienceKey {
  const s = (raw ?? "").trim().toLowerCase();
  if (!s) return "other";
  if (s.includes("realtor") || s.includes("real estate")) return "realtors";
  if (s.includes("therap")) return "therapists";
  if (
    s.includes("executive coach") ||
    s.includes("exec coach") ||
    s.includes("execcoach")
  ) {
    return "execcoaches";
  }
  if (s.includes("recruit")) return "recruiters";
  return "other";
}

function audienceLabel(
  key: BacklogAudienceKey,
  raw: string | null,
): string {
  switch (key) {
    case "realtors":
      return "Realtors";
    case "therapists":
      return "Therapists";
    case "execcoaches":
      return "Executive Coaches";
    case "recruiters":
      return "Recruiters";
    default:
      return raw && raw.trim().length > 0 ? raw : "Other";
  }
}

function audienceBadgeClass(key: BacklogAudienceKey): string {
  switch (key) {
    case "realtors":
      return "bg-blue-500/15 text-blue-400 border-blue-500/30";
    case "therapists":
      return "bg-green-500/15 text-green-400 border-green-500/30";
    case "execcoaches":
      return "bg-purple-500/15 text-purple-400 border-purple-500/30";
    case "recruiters":
      return "bg-orange-500/15 text-orange-400 border-orange-500/30";
    default:
      return "bg-muted text-muted-foreground border-border";
  }
}

function classifyAngle(externalRef: string | null): BacklogAngleKey {
  const s = (externalRef ?? "").toLowerCase();
  if (!s) return "none";
  if (s.includes("_social_proof_") || s.includes("social_proof")) {
    return "social_proof";
  }
  if (s.includes("_pain_") || s.includes("pain_")) return "pain";
  if (s.includes("_outcome_") || s.includes("outcome_")) return "outcome";
  if (s.includes("_curiosity_") || s.includes("curiosity_")) return "curiosity";
  if (s.includes("_reveal_") || s.includes("reveal_")) return "reveal";
  return "none";
}

function angleLabel(key: BacklogAngleKey): string {
  switch (key) {
    case "pain":
      return "Pain";
    case "outcome":
      return "Outcome";
    case "social_proof":
      return "Social Proof";
    case "curiosity":
      return "Curiosity";
    case "reveal":
      return "Reveal";
    default:
      return "—";
  }
}

function generationLabel(
  gs: GenerationStatus,
): { label: string; dotClass: string } {
  switch (gs) {
    case "planned":
      return { label: "Planned", dotClass: "bg-muted-foreground/60" };
    case "generating_scene":
      return { label: "Scene…", dotClass: "bg-amber-400" };
    case "generating_lipsync":
      return { label: "Lipsync…", dotClass: "bg-amber-400" };
    case "generating_subtitles":
      return { label: "Subtitles…", dotClass: "bg-amber-400" };
    case "completed":
      return { label: "Completed", dotClass: "bg-green-500" };
    case "failed":
      return { label: "Failed", dotClass: "bg-red-500" };
    default:
      return { label: String(gs), dotClass: "bg-muted-foreground/60" };
  }
}

function launchLabel(
  status: BacklogStatus,
): { label: string; dotClass: string } {
  switch (status) {
    case "planned":
      return { label: "Not launched", dotClass: "bg-muted-foreground/60" };
    case "live":
      return { label: "Live", dotClass: "bg-green-500" };
    case "killed":
      return { label: "Killed", dotClass: "bg-red-500" };
    default:
      return { label: String(status), dotClass: "bg-muted-foreground/60" };
  }
}

function personaDisplay(
  row: BacklogRow,
  personas: AvailablePersona[],
): { label: string; missing: boolean } {
  if (!row.twin_id && !row.avatar_id) {
    return { label: "— none —", missing: true };
  }
  if (row.twin_id) {
    const match = personas.find(
      (p) => p.source === "twin" && p.id === row.twin_id,
    );
    if (match) {
      return { label: `${match.owner_display_name} — Twin`, missing: false };
    }
    return { label: "Twin", missing: false };
  }
  if (row.avatar_id) {
    const match = personas.find(
      (p) => p.source === "avatar" && p.id === row.avatar_id,
    );
    if (match) {
      return {
        label: `${match.owner_display_name} — Avatar`,
        missing: false,
      };
    }
    return { label: "Avatar", missing: false };
  }
  return { label: "— none —", missing: true };
}

// Human-readable label for the ad set's optimization event. Matches the
// custom_event_type (for OFFSITE_CONVERSIONS) or falls back to a
// friendly version of optimization_goal itself. Parity with what an
// admin sees in Ads Manager's "Results" column.
function resultLabel(row: AdPerformanceRow): { singular: string; plural: string } {
  const eventType = row.custom_event_type;
  if (eventType) {
    const map: Record<string, { singular: string; plural: string }> = {
      START_TRIAL: { singular: "trial start", plural: "trial starts" },
      PURCHASE: { singular: "purchase", plural: "purchases" },
      COMPLETE_REGISTRATION: { singular: "signup", plural: "signups" },
      SUBSCRIBE: { singular: "subscribe", plural: "subscribes" },
      LEAD: { singular: "lead", plural: "leads" },
      ADD_TO_CART: { singular: "add to cart", plural: "adds to cart" },
      INITIATE_CHECKOUT: { singular: "checkout start", plural: "checkout starts" },
      VIEW_CONTENT: { singular: "content view", plural: "content views" },
    };
    if (map[eventType]) return map[eventType];
    // Unknown custom_event_type — humanize it (START_TRIAL → "start trial")
    const words = eventType.toLowerCase().replace(/_/g, " ");
    return { singular: words, plural: `${words}s` };
  }
  switch (row.optimization_goal) {
    case "LINK_CLICKS":
      return { singular: "link click", plural: "link clicks" };
    case "LANDING_PAGE_VIEWS":
      return { singular: "LP view", plural: "LP views" };
    case "LEAD_GENERATION":
      return { singular: "lead", plural: "leads" };
    case "THRUPLAY":
      return { singular: "thruplay", plural: "thruplays" };
    default:
      return { singular: "result", plural: "results" };
  }
}

// FunnelCell — per-ad full funnel (landing page view → view content → start
// trial → lead → purchase) with the step-to-step conversion rate. StartTrial is
// read from offsite_conversion.fb_pixel_custom because FaceFWD fires it as a
// CUSTOM pixel event (the standard StartTrial event records 0). Bars scale to
// the widest stage; the right-hand % is each stage's conversion from the one
// above it, so the drop-off / bottleneck is obvious at a glance.
function FunnelCell({ row }: { row: AdPerformanceRow }) {
  const stages = [
    { key: "lpv", label: "LP view", value: Math.round(row.landing_page_views_7d ?? 0) },
    { key: "vc", label: "View content", value: Math.round(row.view_content_7d ?? 0) },
    { key: "st", label: "Start trial", value: Math.round(row.start_trial_7d ?? 0) },
    { key: "lead", label: "Lead", value: Math.round(row.lead_7d ?? 0) },
    { key: "pur", label: "Purchase", value: Math.round(row.purchase_7d ?? 0) },
  ];

  if (stages.every((s) => s.value === 0)) {
    return (
      <span
        className="text-xs text-muted-ink"
        title="No funnel events attributed by Meta yet for this ad in the selected window."
      >
        — no funnel yet —
      </span>
    );
  }

  const maxVal = Math.max(...stages.map((s) => s.value), 1);

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="flex flex-col gap-[3px] min-w-[260px] cursor-help">
          {stages.map((s, i) => {
            const prev = i > 0 ? stages[i - 1].value : null;
            const conv = prev && prev > 0 ? (s.value / prev) * 100 : null;
            const widthPct = s.value > 0 ? Math.min(100, Math.max(3, (s.value / maxVal) * 100)) : 0;
            const isPurchase = s.key === "pur";
            return (
              <div key={s.key} className="flex items-center gap-1.5 text-[11px] leading-tight">
                <span className="w-[62px] shrink-0 text-muted-ink">{s.label}</span>
                <div className="relative h-3 flex-1 overflow-hidden rounded-sm bg-muted/40">
                  <div
                    className={`h-full rounded-sm ${isPurchase ? "bg-emerald-500" : "bg-[#C95BC4]/70"}`}
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
                <span className="w-[30px] shrink-0 text-right font-mono font-semibold tabular-nums">
                  {s.value}
                </span>
                <span className="w-[34px] shrink-0 text-right font-mono text-[10px] text-muted-ink tabular-nums">
                  {conv !== null ? `${conv.toFixed(0)}%` : ""}
                </span>
              </div>
            );
          })}
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-[300px]">
        <div className="space-y-1 text-xs">
          <div className="font-semibold">Funnel (7d) — step conversion</div>
          <div className="grid grid-cols-3 gap-x-3 gap-y-0.5 font-mono">
            <div className="text-muted-foreground">Stage</div>
            <div className="text-right text-muted-foreground">Count</div>
            <div className="text-right text-muted-foreground">From prev</div>
            {stages.map((s, i) => {
              const prev = i > 0 ? stages[i - 1].value : null;
              const conv = prev && prev > 0 ? (s.value / prev) * 100 : null;
              return (
                <Fragment key={s.key}>
                  <div>{s.label}</div>
                  <div className="text-right">{s.value}</div>
                  <div className="text-right">{conv !== null ? `${conv.toFixed(0)}%` : "—"}</div>
                </Fragment>
              );
            })}
          </div>
          <div className="leading-snug text-muted-foreground">
            Start trial is read from the custom pixel event (FaceFWD fires
            StartTrial as a custom event; the standard one records 0).
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

// ResultsCell — single dynamic conversion metric matching the ad set's
// optimization goal. The pull fn maps optimization_goal +
// custom_event_type to an action_type; the view sums that action_type.
// Result: one number + one CPA per ad, labeled precisely (trial starts /
// purchases / link clicks / whatever the ad set chose).
function ResultsCell({ row }: { row: AdPerformanceRow }) {
  const count = row.results_7d ?? 0;
  const cpa = row.cost_per_result_7d;
  const { singular, plural } = resultLabel(row);
  const lpvs = Math.round(row.landing_page_views_7d ?? 0);

  if (!row.result_action_type) {
    return (
      <span
        className="text-xs text-muted-ink"
        title="Ad set optimization metadata not yet available. Will populate after the next insights pull."
      >
        —
      </span>
    );
  }

  if (count === 0) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="inline-flex flex-col text-xs leading-tight text-muted-ink cursor-help">
            <div className="font-semibold">0 {plural}</div>
            <div className="text-[10px]">{lpvs} LP views</div>
          </div>
        </TooltipTrigger>
        <TooltipContent className="max-w-[260px]">
          <div className="text-xs space-y-1">
            <div className="font-semibold">
              Optimizing for {singular} · {lpvs} landing page view{lpvs === 1 ? "" : "s"}
            </div>
            <div className="text-muted-foreground leading-snug">
              No {plural} attributed by Meta yet. If LPVs are climbing but
              {" "}{plural} stay at 0, the hook earns clicks but the offer
              isn't converting — iterate on the landing page, not the
              creative.
            </div>
          </div>
        </TooltipContent>
      </Tooltip>
    );
  }

  const cpaStr = cpa !== null ? `$${cpa.toFixed(2)}` : "—";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className="inline-flex flex-col text-xs leading-tight text-emerald-600 cursor-help">
          <div className="font-semibold">
            {Math.round(count)} {count === 1 ? singular : plural}
          </div>
          <div className="text-[10px] text-muted-ink">
            {cpaStr} per {singular}
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-[280px]">
        <div className="text-xs space-y-1">
          <div className="font-semibold">Meta {singular} results (7d)</div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono">
            <div>Optimization:</div>
            <div className="text-right">{row.optimization_goal ?? "—"}</div>
            {row.custom_event_type && (
              <>
                <div>Event:</div>
                <div className="text-right">{row.custom_event_type}</div>
              </>
            )}
            <div>{plural.charAt(0).toUpperCase() + plural.slice(1)}:</div>
            <div className="text-right">{Math.round(count)}</div>
            <div>Cost per {singular}:</div>
            <div className="text-right">{cpaStr}</div>
            <div>LP views:</div>
            <div className="text-right">{lpvs}</div>
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

// PerfCell — compact inline GA4 performance summary for a backlog row. Shows
// "—" when the ad hasn't been clicked in GA4 with ?ad_id= in the URL. Color
// drives verdict: green = engaged + clicking through, amber = bouncing
// early, muted = not live. Full tooltip gives the raw breakdown.
function PerfCell({
  adId,
  perf,
  loading,
  isLive,
}: {
  adId: number;
  perf: GA4AdPerfRow | undefined;
  loading: boolean;
  isLive: boolean;
}) {
  if (loading && !perf) {
    return <span className="text-xs text-muted-foreground">…</span>;
  }
  if (!perf || perf.sessions === 0) {
    return (
      <span className="text-xs text-muted-foreground" title={`Ad #${adId} — no GA4 data yet`}>
        —
      </span>
    );
  }
  const avgSec = Math.round(perf.avgEngagementSeconds);
  const bouncePct = Math.round(perf.bounceRate * 100);
  const isEngaged = avgSec >= 10;
  const tone = isLive
    ? isEngaged
      ? "text-emerald-500"
      : "text-amber-500"
    : "text-muted-foreground";
  const scrollRate = perf.sessions > 0 ? Math.round((perf.scrollEvents / perf.sessions) * 100) : 0;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <div className={`inline-flex flex-col text-xs leading-tight ${tone}`}>
          <div className="font-medium">
            {perf.sessions} {perf.sessions === 1 ? "visit" : "visits"}
            <span className="text-muted-foreground"> · {avgSec}s avg</span>
          </div>
          <div className="text-[10px] text-muted-foreground">
            {bouncePct}% bounce · {perf.ctaClicks} CTA
          </div>
        </div>
      </TooltipTrigger>
      <TooltipContent className="max-w-[260px]">
        <div className="text-xs space-y-1">
          <div className="font-semibold">Ad #{adId} — GA4 landing</div>
          <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono">
            <div>Sessions:</div><div className="text-right">{perf.sessions}</div>
            <div>Users:</div><div className="text-right">{perf.users}</div>
            <div>Pageviews:</div><div className="text-right">{perf.pageviews}</div>
            <div>Engaged:</div><div className="text-right">{perf.engagedSessions}</div>
            <div>Bounce:</div><div className="text-right">{bouncePct}%</div>
            <div>Avg time:</div><div className="text-right">{avgSec}s</div>
            <div>Scroll events:</div><div className="text-right">{perf.scrollEvents}{perf.sessions > 0 ? ` (${scrollRate}%)` : ""}</div>
            <div>CTA clicks:</div><div className="text-right">{perf.ctaClicks}</div>
          </div>
          <div className="pt-1 text-muted-foreground">
            {bouncePct >= 70
              ? "High bounce. Hero likely not earning the scroll."
              : isEngaged
                ? "Users are engaging. Watch CTA clicks as the next gate."
                : "Sub-10s engagement. Look at the first-3-seconds match."}
          </div>
        </div>
      </TooltipContent>
    </Tooltip>
  );
}

interface BacklogTableProps {
  planned: BacklogRow[];
  inProcess: BacklogRow[];
  completed: BacklogRow[];
  isLoading: boolean;
  availablePersonas: AvailablePersona[];
  personasLoading: boolean;
  onEdit: (row: BacklogRow) => void;
  onDelete: (row: BacklogRow) => void;
  onGenerate: (row: BacklogRow) => void;
  onLaunch: (row: BacklogRow) => void;
  onPickScene: (row: BacklogRow) => void;
  onUploadImage: (row: BacklogRow) => void;
  onGenerateStaticImage: (row: BacklogRow) => void;
  onExpandMedia: (url: string, kind: "image" | "video", title: string) => void;
  deletingId: number | undefined;
  generatingId: number | undefined;
  uploadingImageId: number | undefined;
  generatingStaticImageId: number | undefined;
  onSwitchToKanban: () => void;
  expandedId: number | null;
  onExpandChange: (id: number | null) => void;
  onSaveInline: (fields: BacklogFormFields, editingId: number) => void;
  inlineSavingId: number | null;
}

function BacklogTable({
  planned,
  inProcess,
  completed,
  isLoading,
  availablePersonas,
  personasLoading,
  onEdit,
  onDelete,
  onGenerate,
  onLaunch,
  onPickScene,
  onUploadImage,
  onGenerateStaticImage,
  onExpandMedia,
  deletingId,
  generatingId,
  uploadingImageId,
  generatingStaticImageId,
  onSwitchToKanban,
  expandedId,
  onExpandChange,
  onSaveInline,
  inlineSavingId,
}: BacklogTableProps) {
  const [sortKey, setSortKey] = useState<BacklogTableSortKey>("title");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [audienceFilter, setAudienceFilter] =
    useState<BacklogTableAudienceFilter>("all");
  const [formatFilter, setFormatFilter] =
    useState<BacklogTableFormatFilter>("all");
  const [statusFilter, setStatusFilter] =
    useState<BacklogTableStatusFilter>("all");
  const [search, setSearch] = useState("");

  const allRows = useMemo<BacklogRow[]>(() => {
    const seen = new Set<number>();
    const out: BacklogRow[] = [];
    for (const row of [...planned, ...inProcess, ...completed]) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      out.push(row);
    }
    return out;
  }, [planned, inProcess, completed]);

  const totalCount = allRows.length;

  const filteredRows = useMemo<BacklogRow[]>(() => {
    const needle = search.trim().toLowerCase();
    return allRows.filter((row) => {
      // Audience filter
      if (audienceFilter !== "all") {
        if (classifyAudience(row.target_audience) !== audienceFilter) {
          return false;
        }
      }
      // Format filter (video / static image)
      if (formatFilter !== "all") {
        if (row.ad_format !== formatFilter) return false;
      }
      // Status filter
      if (statusFilter !== "all") {
        const gs = row.generation_status;
        const s = row.status;
        switch (statusFilter) {
          case "planned":
            if (!(gs === "planned" && s === "planned")) return false;
            break;
          case "in_process":
            if (
              !(
                gs === "generating_scene" ||
                gs === "generating_lipsync" ||
                gs === "generating_subtitles"
              )
            ) {
              return false;
            }
            break;
          case "completed":
            if (!(gs === "completed" && s === "planned")) return false;
            break;
          case "live":
            if (s !== "live") return false;
            break;
          case "failed":
            if (gs !== "failed") return false;
            break;
        }
      }
      // Text search
      if (needle.length > 0) {
        const hay = [
          row.title ?? "",
          row.lipsync_script ?? "",
          row.headline_text ?? "",
        ]
          .join(" \u0000 ")
          .toLowerCase();
        if (!hay.includes(needle)) return false;
      }
      return true;
    });
  }, [allRows, audienceFilter, formatFilter, statusFilter, search]);

  const sortedRows = useMemo<BacklogRow[]>(() => {
    const dir = sortDir === "asc" ? 1 : -1;
    const rows = [...filteredRows];
    rows.sort((a, b) => {
      let cmp = 0;
      switch (sortKey) {
        case "title":
          cmp = (a.title ?? "").localeCompare(b.title ?? "");
          break;
        case "audience": {
          const ak = classifyAudience(a.target_audience);
          const bk = classifyAudience(b.target_audience);
          cmp = audienceLabel(ak, a.target_audience).localeCompare(
            audienceLabel(bk, b.target_audience),
          );
          break;
        }
        case "angle": {
          const ak = classifyAngle(a.external_ref);
          const bk = classifyAngle(b.external_ref);
          cmp = angleLabel(ak).localeCompare(angleLabel(bk));
          break;
        }
        case "generation":
          cmp = generationLabel(a.generation_status).label.localeCompare(
            generationLabel(b.generation_status).label,
          );
          break;
        case "launch":
          cmp = launchLabel(a.status).label.localeCompare(
            launchLabel(b.status).label,
          );
          break;
      }
      if (cmp === 0) cmp = a.id - b.id;
      return cmp * dir;
    });
    return rows;
  }, [filteredRows, sortKey, sortDir]);

  const handleSort = (key: BacklogTableSortKey) => {
    if (key === sortKey) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  const SortIcon = ({ k }: { k: BacklogTableSortKey }) => {
    if (k !== sortKey) {
      return (
        <ArrowUpDown className="h-3 w-3 ml-1 inline-block opacity-50" />
      );
    }
    return sortDir === "asc" ? (
      <ArrowUp className="h-3 w-3 ml-1 inline-block" />
    ) : (
      <ArrowDown className="h-3 w-3 ml-1 inline-block" />
    );
  };

  return (
    <div className="space-y-3">
      {/* Filters — audience / status selects grow 2-up on mobile, search
          spans its own row. Desktop stays a single packed row. */}
      <div className="flex flex-wrap items-center gap-2">
        <Select
          value={audienceFilter}
          onValueChange={(v) =>
            setAudienceFilter(v as BacklogTableAudienceFilter)
          }
        >
          <SelectTrigger className="h-10 sm:h-8 text-xs flex-1 sm:flex-initial sm:w-[180px] min-w-[150px]">
            <SelectValue placeholder="Audience" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All audiences</SelectItem>
            <SelectItem value="realtors">Realtors</SelectItem>
            <SelectItem value="therapists">Therapists</SelectItem>
            <SelectItem value="execcoaches">Executive Coaches</SelectItem>
            <SelectItem value="recruiters">Recruiters</SelectItem>
            <SelectItem value="other">Other</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={formatFilter}
          onValueChange={(v) => setFormatFilter(v as BacklogTableFormatFilter)}
        >
          <SelectTrigger className="h-10 sm:h-8 text-xs flex-1 sm:flex-initial sm:w-[150px] min-w-[130px]">
            <SelectValue placeholder="Format" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All formats</SelectItem>
            <SelectItem value="video">Video</SelectItem>
            <SelectItem value="static_image">Static image</SelectItem>
          </SelectContent>
        </Select>
        <Select
          value={statusFilter}
          onValueChange={(v) => setStatusFilter(v as BacklogTableStatusFilter)}
        >
          <SelectTrigger className="h-10 sm:h-8 text-xs flex-1 sm:flex-initial sm:w-[180px] min-w-[150px]">
            <SelectValue placeholder="Status" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            <SelectItem value="planned">Planned</SelectItem>
            <SelectItem value="in_process">In process</SelectItem>
            <SelectItem value="completed">Completed</SelectItem>
            <SelectItem value="live">Live</SelectItem>
            <SelectItem value="failed">Failed</SelectItem>
          </SelectContent>
        </Select>
        <div className="relative w-full sm:flex-1 sm:min-w-[200px] sm:max-w-[360px]">
          <Search className="h-3.5 w-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-ink pointer-events-none" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search title, script, or headline…"
            className="h-10 sm:h-8 text-xs pl-8"
          />
        </div>
        {(audienceFilter !== "all" ||
          formatFilter !== "all" ||
          statusFilter !== "all" ||
          search.trim().length > 0) && (
          <Button
            variant="ghost"
            size="sm"
            className="h-10 sm:h-8 text-xs"
            onClick={() => {
              setAudienceFilter("all");
              setFormatFilter("all");
              setStatusFilter("all");
              setSearch("");
            }}
          >
            <X className="h-3 w-3 mr-1" /> Clear
          </Button>
        )}
      </div>

      {/* Row count caption */}
      <div className="text-xs text-muted-foreground">
        Showing {sortedRows.length} of {totalCount} ads
      </div>

      {/* Table / empty / loading */}
      {isLoading && totalCount === 0 ? (
        <div className="flex items-center justify-center py-12 border border-border rounded-md">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : sortedRows.length === 0 ? (
        <div className="rounded-md border border-border bg-card p-8 text-center">
          <p className="text-sm text-muted-foreground">
            No ads match these filters. Clear filters or switch to Kanban to
            see the full backlog.
          </p>
          <div className="mt-3 flex items-center justify-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setAudienceFilter("all");
                setStatusFilter("all");
                setSearch("");
              }}
            >
              Clear filters
            </Button>
            <Button variant="ghost" size="sm" onClick={onSwitchToKanban}>
              <Columns3 className="h-3.5 w-3.5 mr-1.5" /> Switch to Kanban
            </Button>
          </div>
        </div>
      ) : (
        <TooltipProvider delayDuration={200}>
          <div className="rounded-[12px] border border-line-1 bg-white overflow-hidden shadow-[0_1px_2px_rgba(13,37,87,0.03)]">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-[36px] p-0" />
                  <TableHead className="w-[64px]">Thumb</TableHead>
                  <TableHead
                    className="cursor-pointer select-none"
                    onClick={() => handleSort("title")}
                  >
                    Title <SortIcon k="title" />
                  </TableHead>
                  <TableHead
                    className="cursor-pointer select-none"
                    onClick={() => handleSort("audience")}
                  >
                    Audience <SortIcon k="audience" />
                  </TableHead>
                  <TableHead
                    className="cursor-pointer select-none"
                    onClick={() => handleSort("angle")}
                  >
                    Angle <SortIcon k="angle" />
                  </TableHead>
                  <TableHead>Persona</TableHead>
                  <TableHead
                    className="cursor-pointer select-none"
                    onClick={() => handleSort("generation")}
                  >
                    Generation <SortIcon k="generation" />
                  </TableHead>
                  <TableHead
                    className="cursor-pointer select-none"
                    onClick={() => handleSort("launch")}
                  >
                    Launch <SortIcon k="launch" />
                  </TableHead>
                  <TableHead className="w-[160px] text-right">
                    Actions
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {sortedRows.map((row) => {
                  const audKey = classifyAudience(row.target_audience);
                  const audLabel = audienceLabel(audKey, row.target_audience);
                  const angleKey = classifyAngle(row.external_ref);
                  const angleLbl = angleLabel(angleKey);
                  const gen = generationLabel(row.generation_status);
                  const launch = launchLabel(row.status);
                  const persona = personaDisplay(row, availablePersonas);
                  const noPersona = !row.twin_id && !row.avatar_id;
                  const isLive = row.status === "live";
                  const isStatic = row.ad_format === "static_image";
                  const generationActive =
                    row.generation_status === "generating_scene" ||
                    row.generation_status === "generating_lipsync" ||
                    row.generation_status === "generating_subtitles";

                  // Action button state: for video rows, "Generate" runs the
                  // scene+lipsync pipeline. For static_image rows, the same
                  // slot becomes "Upload image" (disk → /ad-creatives →
                  // final_image_url). The button toggles based on row.ad_format.
                  const genBusy = generatingId === row.id;
                  const uploadBusy = uploadingImageId === row.id;
                  const genDisabled = isStatic
                    ? uploadBusy || isLive
                    : genBusy ||
                      isLive ||
                      generationActive ||
                      row.generation_status === "completed" ||
                      noPersona;
                  let genReason: string | null = null;
                  if (isStatic) {
                    if (isLive) genReason = "Already launched";
                    else genReason = row.final_image_url ? "Replace image" : "Upload image";
                  } else if (isLive) genReason = "Already launched";
                  else if (row.generation_status === "completed")
                    genReason = "Already generated";
                  else if (generationActive)
                    genReason = "Generation in progress";
                  else if (noPersona) genReason = "Pick a twin or avatar first";

                  // Launch readiness branches on format. Video needs the
                  // generation pipeline to land at "completed"; static just
                  // needs final_image_url to be set.
                  const launchDisabled = isStatic
                    ? !(row.final_image_url && row.status === "planned")
                    : !(row.generation_status === "completed" && row.status === "planned");
                  const launchReason = launchDisabled
                    ? row.status === "live"
                      ? "Already live"
                      : isStatic
                        ? "Upload an image first"
                        : row.generation_status !== "completed"
                          ? "Video not generated yet"
                          : "Not ready to launch"
                    : null;

                  const deleteBusy = deletingId === row.id;
                  const launchedIdSuffix =
                    isLive && row.launched_ad_id
                      ? row.launched_ad_id.slice(-6)
                      : null;

                  const isExpanded = expandedId === row.id;
                  return (
                    <Fragment key={row.id}>
                    <TableRow>
                      {/* Expand chevron */}
                      <TableCell className="p-0 align-middle">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-7 w-7"
                              onClick={() =>
                                onExpandChange(isExpanded ? null : row.id)
                              }
                              aria-label={isExpanded ? "Collapse row" : "Expand row"}
                              aria-expanded={isExpanded}
                            >
                              <ChevronRight
                                className={`h-4 w-4 transition-transform ${isExpanded ? "rotate-90" : ""}`}
                              />
                            </Button>
                          </TooltipTrigger>
                          <TooltipContent>
                            {isExpanded ? "Collapse" : "Expand to edit inline"}
                          </TooltipContent>
                        </Tooltip>
                      </TableCell>
                      {/* Thumbnail — clickable when a final render exists. */}
                      <TableCell>
                        {(() => {
                          const expandUrl = isStatic
                            ? row.final_image_url
                            : row.final_video_url;
                          const expandKind: "image" | "video" | null = isStatic
                            ? row.final_image_url
                              ? "image"
                              : null
                            : row.final_video_url
                              ? "video"
                              : null;
                          const inner = (
                            <div className="relative w-10 h-14 rounded overflow-hidden bg-muted border border-border flex items-center justify-center group">
                              {isStatic ? (
                                row.final_image_url ? (
                                  <img
                                    src={row.final_image_url}
                                    alt=""
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <div className="w-full h-full border border-dashed border-border/80 rounded-sm flex items-center justify-center">
                                    <ImageIcon className="h-3.5 w-3.5 text-muted-foreground/60" />
                                  </div>
                                )
                              ) : row.final_video_url ? (
                                row.scene_image_url ? (
                                  <>
                                    <img
                                      src={row.scene_image_url}
                                      alt=""
                                      className="w-full h-full object-cover"
                                    />
                                    <div className="absolute inset-0 flex items-center justify-center bg-black/30">
                                      <Play className="h-3.5 w-3.5 text-white" />
                                    </div>
                                  </>
                                ) : (
                                  <div className="w-full h-full flex items-center justify-center bg-black/50">
                                    <Play className="h-3.5 w-3.5 text-white" />
                                  </div>
                                )
                              ) : row.scene_image_url ? (
                                <img
                                  src={row.scene_image_url}
                                  alt=""
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <div className="w-full h-full border border-dashed border-border/80 rounded-sm" />
                              )}
                              {expandUrl && expandKind && (
                                <div className="absolute inset-0 bg-black/55 opacity-0 group-hover:opacity-100 flex items-center justify-center text-[8px] font-semibold text-white transition-opacity">
                                  Preview
                                </div>
                              )}
                            </div>
                          );
                          return expandUrl && expandKind ? (
                            <button
                              type="button"
                              onClick={() =>
                                onExpandMedia(expandUrl, expandKind, row.title)
                              }
                              title="Click to preview full size"
                            >
                              {inner}
                            </button>
                          ) : (
                            inner
                          );
                        })()}
                      </TableCell>
                      {/* Title */}
                      <TableCell className="max-w-[200px]">
                        <div
                          className="font-medium text-sm text-foreground truncate"
                          title={row.title}
                        >
                          {row.title || "(untitled)"}
                        </div>
                      </TableCell>
                      {/* Audience */}
                      <TableCell>
                        <Badge
                          variant="outline"
                          className={`text-[10px] ${audienceBadgeClass(audKey)}`}
                        >
                          {audLabel}
                        </Badge>
                      </TableCell>
                      {/* Angle */}
                      <TableCell>
                        <Badge
                          variant="outline"
                          className="text-[10px] bg-muted text-muted-foreground border-border"
                        >
                          {angleLbl}
                        </Badge>
                      </TableCell>
                      {/* Persona */}
                      <TableCell>
                        {persona.missing ? (
                          <span className="italic text-xs text-muted-foreground">
                            {persona.label}
                          </span>
                        ) : (
                          <span className="text-xs text-foreground">
                            {persona.label}
                          </span>
                        )}
                      </TableCell>
                      {/* Generation — for static rows the video pipeline doesn't
                          run, so we show image-upload state instead of the
                          (always 'planned') generation_status enum. */}
                      <TableCell>
                        <div className="inline-flex items-center gap-1.5 text-xs text-foreground">
                          {isStatic ? (
                            <>
                              <span
                                className={`inline-block h-1.5 w-1.5 rounded-full ${
                                  row.final_image_url ? "bg-green-400" : "bg-amber-400"
                                }`}
                              />
                              {row.final_image_url ? "Image uploaded" : "Awaiting upload"}
                            </>
                          ) : (
                            <>
                              <span
                                className={`inline-block h-1.5 w-1.5 rounded-full ${gen.dotClass}`}
                              />
                              {gen.label}
                            </>
                          )}
                        </div>
                      </TableCell>
                      {/* Launch */}
                      <TableCell>
                        <div className="inline-flex items-center gap-1.5 text-xs text-foreground">
                          <span
                            className={`inline-block h-1.5 w-1.5 rounded-full ${launch.dotClass}`}
                          />
                          {launch.label}
                          {launchedIdSuffix && (
                            <span className="text-[10px] text-muted-foreground ml-1">
                              …{launchedIdSuffix}
                            </span>
                          )}
                        </div>
                      </TableCell>
                      {/* Actions */}
                      <TableCell className="text-right">
                        <div className="inline-flex items-center gap-0.5">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7"
                                onClick={() => onEdit(row)}
                                aria-label="Edit"
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Edit</TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className={`h-7 w-7 ${
                                    isStatic
                                      ? row.final_image_url
                                        ? "text-magenta hover:text-magenta-600"
                                        : "text-magenta hover:text-magenta-600"
                                      : row.scene_image_url
                                        ? "text-foreground"
                                        : "text-amber-400/80 hover:text-amber-300"
                                  }`}
                                  onClick={() =>
                                    isStatic ? onGenerateStaticImage(row) : onPickScene(row)
                                  }
                                  disabled={
                                    isStatic
                                      ? generatingStaticImageId === row.id || isLive
                                      : !row.twin_id && !row.avatar_id
                                  }
                                  aria-label={isStatic ? "Generate image with AI" : "Pick scene image"}
                                >
                                  {isStatic && generatingStaticImageId === row.id ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : isStatic ? (
                                    <Sparkles className="h-3.5 w-3.5" />
                                  ) : (
                                    <ImageIcon className="h-3.5 w-3.5" />
                                  )}
                                </Button>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {isStatic
                                ? row.final_image_url
                                  ? "Regenerate image with AI"
                                  : "Generate image with AI (Gemini)"
                                : row.scene_image_url
                                  ? "Change scene image"
                                  : "Pick scene image"}
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className={`h-7 w-7 ${
                                    isStatic && !row.final_image_url
                                      ? "text-amber-400/80 hover:text-amber-300"
                                      : ""
                                  }`}
                                  onClick={() =>
                                    isStatic ? onUploadImage(row) : onGenerate(row)
                                  }
                                  disabled={genDisabled}
                                  aria-label={isStatic ? "Upload image" : "Generate"}
                                >
                                  {(isStatic ? uploadBusy : genBusy) ? (
                                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  ) : isStatic ? (
                                    <Upload className="h-3.5 w-3.5" />
                                  ) : (
                                    <Play className="h-3.5 w-3.5" />
                                  )}
                                </Button>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {genReason ?? (isStatic ? "Upload image" : "Generate video")}
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  variant="ghost"
                                  size="icon"
                                  className="h-7 w-7"
                                  onClick={() => onLaunch(row)}
                                  disabled={launchDisabled}
                                  aria-label="Launch"
                                >
                                  <Rocket className="h-3.5 w-3.5" />
                                </Button>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {launchReason ?? "Launch ad"}
                            </TooltipContent>
                          </Tooltip>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-muted-foreground hover:text-red-400"
                                onClick={() => onDelete(row)}
                                disabled={deleteBusy}
                                aria-label="Delete"
                              >
                                {deleteBusy ? (
                                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                ) : (
                                  <Trash2 className="h-3.5 w-3.5" />
                                )}
                              </Button>
                            </TooltipTrigger>
                            <TooltipContent>Delete</TooltipContent>
                          </Tooltip>
                        </div>
                      </TableCell>
                    </TableRow>
                    {isExpanded && (
                      <TableRow className="bg-muted/20 hover:bg-muted/20">
                        <TableCell colSpan={9} className="p-0">
                          <div className="p-4 border-t border-border">
                            <InlineRowEditor
                              row={row}
                              availablePersonas={availablePersonas}
                              personasLoading={personasLoading}
                              onSave={onSaveInline}
                              onCancel={() => onExpandChange(null)}
                              saving={inlineSavingId === row.id}
                            />
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                    </Fragment>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </TooltipProvider>
      )}
    </div>
  );
}

// ============================================================================
// BacklogTab — extracted from the old AdminAdsBacklog body
// ============================================================================

interface BacklogTabProps {
  viewMode: BacklogViewMode;
  onViewModeChange: (next: BacklogViewMode) => void;
}

function BacklogTab({ viewMode, onViewModeChange }: BacklogTabProps) {
  const { user } = useAuth();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Dialog state
  const [editOpen, setEditOpen] = useState(false);
  const [editingRow, setEditingRow] = useState<BacklogRow | null>(null);
  const [formInitial, setFormInitial] = useState<BacklogFormFields>(
    emptyFormFields(),
  );
  const [csvOpen, setCsvOpen] = useState(false);
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchingRow, setLaunchingRow] = useState<BacklogRow | null>(null);
  // Table inline-edit expansion: only one row is expanded at a time so the
  // admin's focus is always on a single draft.
  const [expandedRowId, setExpandedRowId] = useState<number | null>(null);

  // Media lightbox — full-size preview of the row's final render. Opened
  // from card / table thumbnails so the admin can see the actual ad
  // creative without leaving the page.
  const [lightboxMedia, setLightboxMedia] = useState<{
    url: string;
    kind: "image" | "video";
    title: string;
  } | null>(null);
  const handleExpandMedia = (
    url: string,
    kind: "image" | "video",
    title: string,
  ) => setLightboxMedia({ url, kind, title });

  const planned = useBacklogPlanned();
  const inProcess = useBacklogInProcess();
  const completed = useBacklogCompletedAndLive();
  const variants = useProposedVariants();
  const adSets = useAdSetOptions();
  const availablePersonas = useAvailablePersonas(user?.id ?? null);

  // Realtime: any change to ad_backlog invalidates the three backlog queries.
  // The admin gate at the shell level guarantees we only reach this component
  // as an admin, so the subscription is unconditional here.
  useEffect(() => {
    const channel = supabase
      .channel("admin-ads-backlog-changes")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ad_backlog" },
        () => {
          queryClient.invalidateQueries({ queryKey: QK.planned });
          queryClient.invalidateQueries({ queryKey: QK.inProcess });
          queryClient.invalidateQueries({ queryKey: QK.completed });
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "ad_variant_proposals" },
        () => {
          queryClient.invalidateQueries({ queryKey: QK.variants });
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [queryClient]);

  // Mutations
  const saveBacklog = useMutation({
    mutationFn: async (vars: {
      fields: BacklogFormFields;
      editingId: number | null;
    }): Promise<void> => {
      const twin_id =
        vars.fields.persona_source === "twin"
          ? vars.fields.persona_id || null
          : null;
      const avatar_id =
        vars.fields.persona_source === "avatar"
          ? vars.fields.persona_id || null
          : null;
      const payload = {
        title: vars.fields.title.trim(),
        cta_text: vars.fields.cta_text || null,
        creative_spec: vars.fields.creative_spec || null,
        target_audience: vars.fields.target_audience || null,
        aspect_ratio: vars.fields.aspect_ratio,
        lipsync_script: vars.fields.lipsync_script || null,
        twin_id,
        avatar_id,
        headline_text: vars.fields.headline_text.trim() || null,
        headline_duration_seconds: Number.isFinite(
          vars.fields.headline_duration_seconds,
        )
          ? vars.fields.headline_duration_seconds
          : 5,
        scene_image_id: vars.fields.scene_image_id,
        scene_image_url: vars.fields.scene_image_url,
        meta_destination_url: normalizeDestinationUrl(vars.fields.meta_destination_url) || null,
        meta_primary_text: vars.fields.meta_primary_text.trim() || null,
        ad_format: vars.fields.ad_format,
        final_image_url: vars.fields.final_image_url,
        headline_overlay: vars.fields.headline_overlay.trim() || null,
      };
      if (vars.editingId) {
        const { error } = await supabase
          .from("ad_backlog")
          .update(payload)
          .eq("id", vars.editingId);
        if (error) throw error;
      } else {
        if (!user) throw new Error("Not signed in");
        const { error } = await supabase.from("ad_backlog").insert({
          ...payload,
          source: "manual",
          generation_status: "planned",
          status: "planned",
          user_id: user.id,
        });
        if (error) throw error;
      }
    },
    onSuccess: (_d, vars) => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({
        title: vars.editingId ? "Ad updated" : "Ad created",
      });
      setEditOpen(false);
      setEditingRow(null);
      // Also collapse the inline-edit row if this save came from the table's
      // expanded row. No-op for new rows (editingId=null) or if nothing was
      // expanded.
      if (vars.editingId && vars.editingId === expandedRowId) {
        setExpandedRowId(null);
      }
    },
    onError: (err: unknown) => {
      toast({
        title: "Save failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const deleteBacklog = useMutation({
    mutationFn: async (id: number): Promise<void> => {
      const { error } = await supabase.from("ad_backlog").delete().eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({ title: "Deleted" });
    },
    onError: (err: unknown) => {
      toast({
        title: "Delete failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const addVariantToBacklog = useMutation({
    mutationFn: async (v: BacklogVariantProposal): Promise<void> => {
      if (!user) throw new Error("Not signed in");
      const parent = v.parent_ad_name ?? v.parent_ad_id;
      const title = `[Variant] ${v.angle ?? "variant"} for ${parent}`;
      // Merge hook + body from the variant proposal into a single lipsync_script
      // since the backlog schema no longer tracks hook/body separately — script
      // is the source of truth for what the twin says.
      const script = [v.proposed_hook, v.proposed_body]
        .map((s) => (s ?? "").trim())
        .filter(Boolean)
        .join(" ");
      const { error: insertErr } = await supabase.from("ad_backlog").insert({
        title,
        lipsync_script: script || null,
        cta_text: v.proposed_cta,
        brief: v.rationale,
        creative_spec: `Scene concept: ${v.angle ?? "variant"}`,
        source: "variant",
        variant_proposal_id: v.id,
        generation_status: "planned",
        status: "planned",
        aspect_ratio: "9:16",
        user_id: user.id,
      });
      if (insertErr) throw insertErr;
      const { error: updateErr } = await supabase
        .from("ad_variant_proposals")
        .update({ used: true })
        .eq("id", v.id);
      if (updateErr) throw updateErr;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.variants });
      toast({ title: "Added to backlog" });
    },
    onError: (err: unknown) => {
      toast({
        title: "Add failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const discardVariant = useMutation({
    mutationFn: async (id: number): Promise<void> => {
      const { error } = await supabase
        .from("ad_variant_proposals")
        .update({ used: true })
        .eq("id", id);
      if (error) throw error;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.variants });
      toast({ title: "Discarded" });
    },
    onError: (err: unknown) => {
      toast({
        title: "Discard failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  // "Generate variations" — invokes admin-ads-generate-variations, which
  // calls Claude (with the paid-ads skill principles inlined) to produce
  // N hook/script/headline variations of the picked source row, then
  // inserts them as planned ad_backlog rows. Persona, scene image,
  // template_kind, and aspect ratio carry over so the new rows are
  // ready to render with one Generate click.
  const generateVariationsMutation = useMutation({
    mutationFn: async (vars: {
      sourceId: number;
      count: number;
    }): Promise<{ inserted_count: number }> => {
      const { data, error } = await supabase.functions.invoke(
        "admin-ads-generate-variations",
        {
          body: {
            source_ad_backlog_id: vars.sourceId,
            count: vars.count,
          },
        },
      );
      if (error) throw error;
      const ok = data && typeof data === "object" && (data as { success?: boolean }).success;
      if (!ok) {
        const msg = (data as { error?: string })?.error ?? "unknown_error";
        throw new Error(msg);
      }
      return {
        inserted_count: Number((data as { inserted_count?: number }).inserted_count ?? 0),
      };
    },
    onSuccess: ({ inserted_count }) => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({
        title: `${inserted_count} variation${inserted_count === 1 ? "" : "s"} added`,
        description: "Open the Planned column to review and launch.",
      });
      setEditOpen(false);
      setEditingRow(null);
    },
    onError: (err: unknown) => {
      toast({
        title: "Generate variations failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const launchMutation = useMutation({
    mutationFn: async (vars: {
      ad_backlog_id: number;
      fields: LaunchFormFields;
    }) => {
      // Always send every field the backend understands. The edge function
      // falls back to the ad_backlog row values for anything omitted, but
      // shipping all seven keeps the request self-describing and makes the
      // meta_actions_log audit trail consistent.
      const payload = {
        ad_backlog_id: vars.ad_backlog_id,
        ad_set_id: vars.fields.ad_set_id.trim(),
        destination_url: normalizeDestinationUrl(vars.fields.destination_url),
        primary_text: vars.fields.primary_text,
        headline: vars.fields.headline,
        link_description: vars.fields.link_description,
        cta_type: vars.fields.cta_type,
        ...(vars.fields.ad_name_override.trim().length > 0
          ? { ad_name_override: vars.fields.ad_name_override.trim() }
          : {}),
      };
      const { data, error } = await supabase.functions.invoke(
        "admin-meta-launch-ad",
        { body: payload },
      );
      if (error) throw error;
      if (data?.success === false) {
        throw new Error(data.error ?? "launch_failed");
      }
      return data as {
        success: true;
        ad_backlog_id: number;
        ad_id: string;
        creative_id: string;
        video_id: string;
        actor_email: string;
        launched?: {
          ad_set_id: string;
          destination_url: string;
          primary_text: string;
          headline: string;
          cta_type: string;
          instagram_actor_id: string | null;
        };
      };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({
        title: "Launched!",
        description: `Ad ${data.ad_id} created PAUSED. Check Ads Manager to activate.`,
      });
      setLaunchOpen(false);
      setLaunchingRow(null);
    },
    onError: (err: unknown) => {
      toast({
        title: "Launch failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const generateMutation = useMutation({
    mutationFn: async (ad_backlog_id: number) => {
      const { data, error } = await supabase.functions.invoke(
        "admin-ads-generate-video",
        {
          body: { ad_backlog_id },
        },
      );
      if (error) throw error;
      if (data?.success === false) {
        throw new Error(data.error ?? "generation_failed");
      }
      return data as {
        success: true;
        ad_backlog_id: number;
        lipsync_job_id?: string;
        generation_status?: string;
        skipped?: boolean;
      };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      toast({
        title: "Generating",
        description: data?.skipped
          ? `Already ${data.generation_status}.`
          : "Scene + lipsync kicked off. The Realtime subscription will move the card when each stage completes.",
      });
    },
    onError: (err: unknown) => {
      toast({
        title: "Generation failed to start",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  // Generate the static base image. Two paths share this mutation:
  //   - When template_kind is set: dispatch to admin-ads-render-template
  //     (Satori/HTML→PNG, pixel-perfect text + brand colors, repeatable).
  //   - Otherwise: fall back to admin-ads-generate-static-image (Gemini
  //     text-to-image), which is what the seeded photo concepts use.
  // Caller passes the row so we can read template_kind without a refetch.
  const generateStaticImageMutation = useMutation({
    mutationFn: async (input: { row: BacklogRow }): Promise<string> => {
      const fnName = input.row.template_kind
        ? "admin-ads-render-template"
        : "admin-ads-generate-static-image";
      const { data, error } = await supabase.functions.invoke(
        fnName,
        { body: { ad_backlog_id: input.row.id } },
      );
      if (error) throw error;
      if (data?.success === false) throw new Error(data.error ?? "generation_failed");
      return data.image_url as string;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({ title: "Image generated", description: "Ready to launch." });
    },
    onError: (err: unknown) => {
      toast({
        title: "Generation failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  // Upload a pre-produced static image to the ad-creatives bucket and stamp
  // final_image_url on the row. Used by static_image rows whose base images
  // come from external tools (Figma + Flux/Ideogram), not the AI twin
  // pipeline. The launcher reads final_image_url and posts it to Meta's
  // /act_{id}/adimages endpoint.
  const uploadImageMutation = useMutation({
    mutationFn: async (input: { rowId: number; file: File }): Promise<string> => {
      const ext = (input.file.name.split(".").pop() || "png").toLowerCase();
      const safeExt = ["png", "jpg", "jpeg", "webp"].includes(ext) ? ext : "png";
      const path = `static/${input.rowId}/${Date.now()}.${safeExt}`;
      const { error: uploadErr } = await supabase.storage
        .from("ad-creatives")
        .upload(path, input.file, {
          contentType: input.file.type || `image/${safeExt}`,
          upsert: false,
        });
      if (uploadErr) throw uploadErr;
      const { data: pub } = supabase.storage.from("ad-creatives").getPublicUrl(path);
      const { error: updateErr } = await supabase
        .from("ad_backlog")
        .update({ final_image_url: pub.publicUrl })
        .eq("id", input.rowId);
      if (updateErr) throw updateErr;
      return pub.publicUrl;
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({ title: "Image uploaded", description: "Ready to launch." });
    },
    onError: (err: unknown) => {
      toast({
        title: "Upload failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const importCsv = useMutation({
    mutationFn: async (
      rows: CsvRow[],
    ): Promise<{ imported: number; updated: number }> => {
      if (rows.length === 0) return { imported: 0, updated: 0 };

      // Explicit updated_at so UPDATE upserts refresh it (the table has no trigger).
      // INSERT upserts will get both created_at (via default) and updated_at (this value)
      // within milliseconds of each other; UPDATEs will leave created_at alone.
      const nowIso = new Date().toISOString();
      const payload = rows.map((r) => ({
        external_ref: r.external_ref,
        title: r.title,
        brief: r.brief || null,
        cta_text: r.cta_text || null,
        creative_spec: r.creative_spec || null,
        target_audience: r.target_audience || null,
        lipsync_script: r.lipsync_script || null,
        source: "csv" as const,
        generation_status: "planned" as const,
        status: "planned" as const,
        updated_at: nowIso,
      }));

      // Upsert with .select() so we can count new vs updated from the returned
      // rows — race-free (no separate pre-query window).
      const { data: upserted, error: upsertErr } = await supabase
        .from("ad_backlog")
        .upsert(payload, {
          onConflict: "external_ref",
          ignoreDuplicates: false,
        })
        .select("external_ref, created_at, updated_at");
      if (upsertErr) throw upsertErr;

      let imported = 0;
      let updated = 0;
      for (const row of upserted ?? []) {
        const r = row as { created_at?: string | null; updated_at?: string | null };
        if (!r.created_at || !r.updated_at) { updated += 1; continue; }
        // If created_at is within 2 seconds of updated_at, treat as fresh INSERT.
        // Anything older → existing row was UPDATED by this upsert.
        const gapMs = new Date(r.updated_at).getTime() - new Date(r.created_at).getTime();
        if (gapMs < 2000) imported += 1;
        else updated += 1;
      }
      return { imported, updated };
    },
    onSuccess: (res) => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      toast({
        title: "CSV imported",
        description: `${res.imported} new · ${res.updated} updated`,
      });
      setCsvOpen(false);
    },
    onError: (err: unknown) => {
      toast({
        title: "Import failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  // Handlers
  const openNew = () => {
    setEditingRow(null);
    setFormInitial(emptyFormFields());
    setEditOpen(true);
  };
  const openEdit = (row: BacklogRow) => {
    setEditingRow(row);
    setFormInitial(rowToFormFields(row));
    setEditOpen(true);
  };
  const handleDelete = (row: BacklogRow) => {
    if (typeof window !== "undefined") {
      const ok = window.confirm(`Delete "${row.title}"? This cannot be undone.`);
      if (!ok) return;
    }
    deleteBacklog.mutate(row.id);
  };
  // Scene-image quick picker state. Lives at the backlog level so both the
  // card (kanban) and table views can trigger it, and so we can chain
  // "pick → save → generate" when the user clicked Generate on an avatar-
  // based row that doesn't have a scene image yet (the edge function
  // hard-fails that case with `avatar_requires_picked_scene_image`).
  const [scenePickRow, setScenePickRow] = useState<BacklogRow | null>(null);
  const [pendingGenerateRowId, setPendingGenerateRowId] = useState<number | null>(null);

  // Resolve the persona owner_user_id for a row by matching its twin_id /
  // avatar_id against the already-fetched availablePersonas list. Returns
  // undefined if the persona isn't known (row missing a persona, or the
  // persona isn't in the admin-authorized allowlist) — in that case the
  // picker dialog's own gate shows "Select a persona first" messaging.
  const resolveScenePickerOwner = (row: BacklogRow | null): string | undefined => {
    if (!row) return undefined;
    const personas = availablePersonas.data ?? [];
    if (row.twin_id) {
      return personas.find((p) => p.id === row.twin_id && p.source === "twin")?.owner_user_id;
    }
    if (row.avatar_id) {
      return personas.find((p) => p.id === row.avatar_id && p.source === "avatar")?.owner_user_id;
    }
    return undefined;
  };

  const setSceneImageMutation = useMutation({
    mutationFn: async (vars: {
      rowId: number;
      scene_image_id: string;
      scene_image_url: string;
    }) => {
      const { error } = await supabase
        .from("ad_backlog")
        .update({
          scene_image_id: vars.scene_image_id,
          scene_image_url: vars.scene_image_url,
          updated_at: new Date().toISOString(),
        })
        .eq("id", vars.rowId);
      if (error) throw error;
      return vars.rowId;
    },
    onSuccess: (rowId) => {
      queryClient.invalidateQueries({ queryKey: QK.planned });
      queryClient.invalidateQueries({ queryKey: QK.inProcess });
      queryClient.invalidateQueries({ queryKey: QK.completed });
      // If this save was kicked off by a Generate click on an avatar-based
      // row without a scene image, fire generate now that the row has one.
      if (pendingGenerateRowId === rowId) {
        setPendingGenerateRowId(null);
        generateMutation.mutate(rowId);
      }
    },
    onError: (err: unknown) => {
      setPendingGenerateRowId(null);
      toast({
        title: "Could not save scene image",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  // Avatar-based rows can auto-generate a scene image from the row's
  // creative_spec instead of forcing the admin to pre-create one in
  // Creator Studio. Calls generate-scene-image in avatar mode, then
  // hands the result to setSceneImageMutation — which (via the existing
  // pendingGenerateRowId chain) fires the video generate as the final
  // step, so one Generate click drives scene → save → video end-to-end.
  const generateSceneFromSpecMutation = useMutation({
    mutationFn: async (vars: { row: BacklogRow; persona: AvailablePersona }) => {
      const { row, persona } = vars;
      if (!user?.id) throw new Error("Not signed in");
      if (!persona.image_url) {
        throw new Error("Avatar has no reference image to seed from");
      }
      const spec = row.creative_spec?.trim() ?? "";
      if (!spec) {
        throw new Error("creative_spec is empty — add a scene description first");
      }
      const { data, error } = await supabase.functions.invoke(
        "generate-scene-image",
        {
          body: {
            prompt: spec,
            userId: user.id,
            aspectRatio: row.aspect_ratio,
            referenceMode: "avatar",
            // In avatar mode the edge function reads twinId as creator_avatars.id
            // and stamps creator_avatar_id on the resulting scene_images row.
            twinId: persona.id,
            avatarName: persona.name,
            referenceImages: [persona.image_url],
            batchCount: 1,
            // Keep the scene under the admin's user_id instead of the avatar
            // owner's. AdminAds references scene_image_id directly on the
            // ad_backlog row, so the autopilot-sharing override would only
            // bury the scene in the spokesperson's library for no reason.
            keepCallerOwnership: true,
          },
        },
      );
      if (error) throw error;
      if (data?.success === false) {
        throw new Error(data.error ?? "scene_generation_failed");
      }
      const first = Array.isArray(data?.sceneImages) ? data.sceneImages[0] : null;
      const sceneId: string | undefined = first?.id;
      const sceneUrl: string | undefined = first?.image_url;
      if (!sceneId || !sceneUrl) {
        const failedCount = Number(data?.failedCount ?? 0);
        const reasons = data?.failureReasons ?? {};
        const reasonSummary = Object.keys(reasons).length
          ? Object.entries(reasons).map(([k, v]) => `${k}: ${v}`).join(", ")
          : "unknown";
        throw new Error(
          failedCount > 0
            ? `Generator returned no image (failed: ${reasonSummary})`
            : "Generator returned no image",
        );
      }
      return {
        rowId: row.id,
        scene_image_id: sceneId,
        scene_image_url: sceneUrl,
      };
    },
    onSuccess: (vars) => {
      setSceneImageMutation.mutate(vars);
    },
    onError: (err: unknown) => {
      setPendingGenerateRowId(null);
      toast({
        title: "Scene generation failed",
        description: err instanceof Error ? err.message : String(err),
        variant: "destructive",
      });
    },
  });

  const handlePickScene = (row: BacklogRow) => {
    if (!row.twin_id && !row.avatar_id) {
      toast({
        title: "Pick a persona first",
        description: "Assign a twin or avatar before picking a scene image.",
      });
      return;
    }
    if (!resolveScenePickerOwner(row)) {
      toast({
        title: "Persona not available",
        description:
          "The assigned persona isn't in the admin-authorized allowlist, so we can't list its scene images.",
        variant: "destructive",
      });
      return;
    }
    setScenePickRow(row);
  };

  const handleGenerate = (row: BacklogRow) => {
    // Avatar-based row without a scene image: auto-generate one from the
    // row's creative_spec instead of forcing a pre-existing scene. The
    // generate → save → video chain runs end-to-end on a single click.
    // If creative_spec is empty we fall back to the picker so the admin
    // can hand-pick from existing scenes — same as the legacy behavior.
    const isAvatarOnly = !!row.avatar_id && !row.twin_id;
    if (isAvatarOnly && !row.scene_image_url) {
      const persona =
        availablePersonas.data?.find(
          (p) => p.source === "avatar" && p.id === row.avatar_id,
        ) ?? null;

      if (!persona) {
        toast({
          title: "Avatar not authorized",
          description:
            "The assigned avatar isn't in the admin-authorized allowlist.",
          variant: "destructive",
        });
        return;
      }

      const hasSpec = (row.creative_spec ?? "").trim().length > 0;
      const hasReference = !!persona.image_url;

      if (hasSpec && hasReference) {
        setPendingGenerateRowId(row.id);
        generateSceneFromSpecMutation.mutate({ row, persona });
        return;
      }

      // Fallback: spec or reference missing → open picker so admin can
      // pick an existing scene image. setSceneImageMutation will chain
      // into generateMutation via pendingGenerateRowId.
      if (!resolveScenePickerOwner(row)) {
        toast({
          title: "Can't pick a scene",
          description:
            "The avatar's owner isn't in the admin-authorized allowlist, so we can't list their scene images.",
          variant: "destructive",
        });
        return;
      }
      setPendingGenerateRowId(row.id);
      setScenePickRow(row);
      return;
    }
    generateMutation.mutate(row.id);
  };
  const handleLaunch = (row: BacklogRow) => {
    setLaunchingRow(row);
    setLaunchOpen(true);
  };

  const handleGenerateStaticImage = (row: BacklogRow) => {
    if (row.ad_format !== "static_image") return;
    generateStaticImageMutation.mutate({ row });
  };

  // Static-image upload handler: open native file picker, hand the chosen
  // file to the upload mutation. We render the input transiently rather than
  // keeping a hidden one in JSX so the picker can target a specific row.
  const handleUploadImage = (row: BacklogRow) => {
    if (row.ad_format !== "static_image") return;
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/png,image/jpeg,image/webp";
    input.onchange = () => {
      const f = input.files?.[0];
      if (!f) return;
      // Meta hard limit on static creatives: 30MB. Reject early; the upload
      // would fail at the /adimages step otherwise with a less-clear error.
      if (f.size > 30 * 1024 * 1024) {
        toast({
          title: "Image too large",
          description: "Max 30MB. Compress and try again.",
          variant: "destructive",
        });
        return;
      }
      uploadImageMutation.mutate({ rowId: row.id, file: f });
    };
    input.click();
  };

  const plannedRows = useMemo(() => planned.data ?? [], [planned.data]);
  const inProcessRows = useMemo(() => inProcess.data ?? [], [inProcess.data]);
  const completedRows = useMemo(() => completed.data ?? [], [completed.data]);
  const proposedRows = useMemo(() => variants.data ?? [], [variants.data]);
  // Single list passed to the "Generate variations" picker. Includes
  // every backlog row regardless of column so the admin can pick a
  // proven live ad just as easily as a planned draft.
  const allBacklogRows = useMemo(
    () => [...plannedRows, ...inProcessRows, ...completedRows],
    [plannedRows, inProcessRows, completedRows],
  );

  const deletingId = deleteBacklog.isPending
    ? (deleteBacklog.variables as number | undefined)
    : undefined;
  // The button stays in "Generating…" state across the whole chain:
  // scene-from-spec → save → video. pendingGenerateRowId covers the gap
  // between mutation transitions so the UI never blinks idle mid-flight.
  const generatingId = generateMutation.isPending
    ? (generateMutation.variables as number | undefined)
    : generateSceneFromSpecMutation.isPending
      ? (
          generateSceneFromSpecMutation.variables as
            | { row: BacklogRow }
            | undefined
        )?.row.id
      : (pendingGenerateRowId ?? undefined);
  const uploadingImageId = uploadImageMutation.isPending
    ? (uploadImageMutation.variables as { rowId: number } | undefined)?.rowId
    : undefined;
  const generatingStaticImageId = generateStaticImageMutation.isPending
    ? (generateStaticImageMutation.variables as { row: BacklogRow } | undefined)?.row.id
    : undefined;

  return (
    <div className="space-y-6">
      {/* Header row with Import CSV */}
      {/* Actions row — mobile stacks view-toggle on its own row, then New ad /
          Import CSV side-by-side full-width for easy thumb-reach. md+ collapses
          to a single right-aligned toolbar. */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-end gap-2 flex-wrap">
        {/* Kanban / Table segmented control — grows full-width on mobile so
            both chips meet tap-target spec, shrinks back to a compact pill at
            sm+ where there's room. */}
        <div className="flex gap-1 bg-canvas-2 p-1 rounded-[10px] w-full sm:w-auto sm:mr-1">
          <button
            type="button"
            onClick={() => onViewModeChange("kanban")}
            className={cn(
              "flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-[7px] text-[13px] font-semibold transition-all min-h-[40px] sm:min-h-0",
              viewMode === "kanban"
                ? "bg-white text-deepblue shadow-[0_1px_2px_rgba(13,37,87,0.08)]"
                : "bg-transparent text-muted-ink hover:text-ink-2",
            )}
          >
            <Columns3 className="w-3.5 h-3.5" /> Kanban
          </button>
          <button
            type="button"
            onClick={() => onViewModeChange("table")}
            className={cn(
              "flex-1 sm:flex-initial flex items-center justify-center gap-1.5 px-3 py-2 sm:py-1.5 rounded-[7px] text-[13px] font-semibold transition-all min-h-[40px] sm:min-h-0",
              viewMode === "table"
                ? "bg-white text-deepblue shadow-[0_1px_2px_rgba(13,37,87,0.08)]"
                : "bg-transparent text-muted-ink hover:text-ink-2",
            )}
          >
            <Table2 className="w-3.5 h-3.5" /> Table
          </button>
        </div>
        <div className="flex gap-2 w-full sm:w-auto">
          <Button
            size="sm"
            onClick={openNew}
            className="flex-1 sm:flex-initial bg-brand-grad text-white border-0 shadow-[0_6px_20px_-6px_rgba(201,91,196,0.55)] hover:opacity-95 gap-1.5 min-h-[40px] sm:min-h-0"
          >
            <Plus className="w-3.5 h-3.5" /> New ad
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setCsvOpen(true)}
            className="flex-1 sm:flex-initial gap-1.5 min-h-[40px] sm:min-h-0"
          >
            <Upload className="w-3.5 h-3.5" /> Import CSV
          </Button>
        </div>
      </div>

      {/* Error banner if any column failed */}
      {(planned.isError ||
        inProcess.isError ||
        completed.isError ||
        variants.isError) && (
        <div className="rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-400 inline-flex items-center gap-2">
          <AlertTriangle className="h-4 w-4" /> One or more columns failed to
          load. Try refreshing.
        </div>
      )}

      {viewMode === "table" ? (
        <BacklogTable
          planned={plannedRows}
          inProcess={inProcessRows}
          completed={completedRows}
          isLoading={
            planned.isLoading || inProcess.isLoading || completed.isLoading
          }
          availablePersonas={availablePersonas.data ?? []}
          personasLoading={availablePersonas.isLoading}
          onEdit={openEdit}
          onDelete={handleDelete}
          onGenerate={handleGenerate}
          onLaunch={handleLaunch}
          onPickScene={handlePickScene}
          onUploadImage={handleUploadImage}
          onGenerateStaticImage={handleGenerateStaticImage}
          onExpandMedia={handleExpandMedia}
          expandedId={expandedRowId}
          onExpandChange={setExpandedRowId}
          onSaveInline={(fields, editingId) =>
            saveBacklog.mutate({ fields, editingId })
          }
          inlineSavingId={
            saveBacklog.isPending
              ? (saveBacklog.variables?.editingId ?? null)
              : null
          }
          deletingId={deletingId}
          generatingId={generatingId}
          uploadingImageId={uploadingImageId}
          generatingStaticImageId={generatingStaticImageId}
          onSwitchToKanban={() => onViewModeChange("kanban")}
        />
      ) : (
      /* Kanban */
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
        {/* Planned */}
        <Column
          title="Planned"
          count={plannedRows.length}
          action={
            <Button size="sm" className="h-7 text-xs" onClick={openNew}>
              <Plus className="h-3 w-3 mr-1" /> New ad
            </Button>
          }
        >
          {planned.isLoading && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
          {!planned.isLoading && plannedRows.length === 0 && (
            <div className="text-xs text-muted-foreground p-3 italic">
              No planned ads. Add one above or import from CSV.
            </div>
          )}
          {plannedRows.map((row) => (
            <BacklogCard
              key={row.id}
              row={row}
              onEdit={openEdit}
              onDelete={handleDelete}
              onGenerate={handleGenerate}
              onLaunch={handleLaunch}
              onPickScene={handlePickScene}
              onUploadImage={handleUploadImage}
              onGenerateStaticImage={handleGenerateStaticImage}
              onExpandMedia={handleExpandMedia}
              deleting={deletingId === row.id}
              generating={generatingId === row.id}
              uploadingImage={uploadingImageId === row.id}
              generatingStaticImage={generatingStaticImageId === row.id}
              variant="planned"
            />
          ))}
        </Column>

        {/* Proposed */}
        <Column title="Proposed" count={proposedRows.length}>
          {variants.isLoading && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
          {!variants.isLoading && proposedRows.length === 0 && (
            <div className="text-xs text-muted-foreground p-3 italic">
              No variant proposals yet. Variants appear here when Claude
              suggests them for scale-flagged ads.
            </div>
          )}
          {proposedRows.map((v) => (
            <ProposedCard
              key={v.id}
              variant={v}
              onAdd={(x) => addVariantToBacklog.mutate(x)}
              onDiscard={(x) => discardVariant.mutate(x.id)}
              busy={
                (addVariantToBacklog.isPending &&
                  addVariantToBacklog.variables?.id === v.id) ||
                (discardVariant.isPending && discardVariant.variables === v.id)
              }
            />
          ))}
        </Column>

        {/* In process */}
        <Column title="In process" count={inProcessRows.length}>
          {inProcess.isLoading && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
          {!inProcess.isLoading && inProcessRows.length === 0 && (
            <div className="text-xs text-muted-foreground p-3 italic">
              Nothing generating right now.
            </div>
          )}
          {inProcessRows.map((row) => (
            <BacklogCard
              key={row.id}
              row={row}
              onEdit={openEdit}
              onDelete={handleDelete}
              onGenerate={handleGenerate}
              onLaunch={handleLaunch}
              onPickScene={handlePickScene}
              onUploadImage={handleUploadImage}
              onGenerateStaticImage={handleGenerateStaticImage}
              onExpandMedia={handleExpandMedia}
              deleting={deletingId === row.id}
              generating={generatingId === row.id}
              uploadingImage={uploadingImageId === row.id}
              generatingStaticImage={generatingStaticImageId === row.id}
              variant="in-process"
            />
          ))}
        </Column>

        {/* Completed */}
        <Column
          title="Completed"
          count={completedRows.length}
          accent="text-foreground"
        >
          {completed.isLoading && (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
          {!completed.isLoading && completedRows.length === 0 && (
            <div className="text-xs text-muted-foreground p-3 italic">
              No completed ads yet. Generate one from a Planned row.
            </div>
          )}
          {completedRows.map((row) => (
            <BacklogCard
              key={row.id}
              row={row}
              onEdit={openEdit}
              onDelete={handleDelete}
              onGenerate={handleGenerate}
              onLaunch={handleLaunch}
              onPickScene={handlePickScene}
              onUploadImage={handleUploadImage}
              onGenerateStaticImage={handleGenerateStaticImage}
              onExpandMedia={handleExpandMedia}
              deleting={deletingId === row.id}
              generating={generatingId === row.id}
              uploadingImage={uploadingImageId === row.id}
              generatingStaticImage={generatingStaticImageId === row.id}
              variant="completed"
            />
          ))}
        </Column>
      </div>
      )}

      <EditDialog
        open={editOpen}
        onOpenChange={(o) => {
          setEditOpen(o);
          if (!o) setEditingRow(null);
        }}
        initial={formInitial}
        editingId={editingRow?.id ?? null}
        onSave={(fields, editingId) => saveBacklog.mutate({ fields, editingId })}
        saving={saveBacklog.isPending}
        availablePersonas={availablePersonas.data ?? []}
        personasLoading={availablePersonas.isLoading}
        allAds={allBacklogRows}
        onGenerateVariations={(sourceId, count) =>
          generateVariationsMutation.mutate({ sourceId, count })
        }
        generatingVariations={generateVariationsMutation.isPending}
      />

      <CsvDialog
        open={csvOpen}
        onOpenChange={setCsvOpen}
        onImport={(rows) => importCsv.mutate(rows)}
        importing={importCsv.isPending}
      />

      <MediaLightbox
        url={lightboxMedia?.url ?? null}
        kind={lightboxMedia?.kind ?? null}
        title={lightboxMedia?.title}
        onClose={() => setLightboxMedia(null)}
      />

      {/* Inline scene-image picker — opened from the card / table when an
          admin wants to pick a scene image outside the Edit dialog, or as
          the first step of a Generate click on an avatar-based row that has
          no scene yet. onPick saves the selection to the row; if the click
          came from Generate, setSceneImageMutation's onSuccess chains the
          generate mutation so the admin's single action ("Generate") still
          completes end-to-end. */}
      <SceneImagePickerDialog
        open={scenePickRow !== null}
        ownerUserId={resolveScenePickerOwner(scenePickRow)}
        creatorAvatarId={scenePickRow?.avatar_id ?? undefined}
        creatorAvatarName={
          (scenePickRow?.avatar_id &&
            availablePersonas.data?.find(
              (p) => p.source === "avatar" && p.id === scenePickRow.avatar_id,
            )?.name) ||
          undefined
        }
        personas={availablePersonas.data ?? []}
        onOpenChange={(v) => {
          if (!v) {
            setScenePickRow(null);
            setPendingGenerateRowId(null);
          }
        }}
        onPick={({ id, url }) => {
          if (!scenePickRow) return;
          setSceneImageMutation.mutate({
            rowId: scenePickRow.id,
            scene_image_id: id,
            scene_image_url: url,
          });
          setScenePickRow(null);
        }}
      />

      <LaunchDialog
        open={launchOpen}
        onOpenChange={(o) => {
          setLaunchOpen(o);
          if (!o) setLaunchingRow(null);
        }}
        row={launchingRow}
        adSets={adSets.data ?? []}
        adSetsLoading={adSets.isLoading}
        onSubmit={(fields) => {
          if (!launchingRow) return;
          launchMutation.mutate({
            ad_backlog_id: launchingRow.id,
            fields,
          });
        }}
        launching={launchMutation.isPending}
      />
    </div>
  );
}

// ============================================================================
// Shell — admin gate + Performance/Backlog segmented control
// ============================================================================

type AdminAdsTab = "performance" | "backlog";
type BacklogViewMode = "kanban" | "table";

function coerceTab(v: string | null): AdminAdsTab {
  return v === "backlog" ? "backlog" : "performance";
}

function coerceViewMode(v: string | null): BacklogViewMode {
  return v === "table" ? "table" : "kanban";
}

export default function AdminAds() {
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);

  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = coerceTab(searchParams.get("tab"));
  const backlogViewMode = coerceViewMode(searchParams.get("view"));

  // Header-rollup stats for PageHeadV2. React Query dedupes on queryKey so these
  // reads share cache with the tab components. Both are cheap (pk index scans on
  // ad_performance_signals / ad_backlog). Stats per tab:
  //   Performance → 7d spend sum, avg CTR, count of ads analysed
  //   Backlog → live count, awaiting-launch count, in-flight generation count
  const headerPerf = useAdPerformance();
  const headerInProcess = useBacklogInProcess();
  const headerCompleted = useBacklogCompletedAndLive();

  const perfStats = useMemo(() => {
    const rows = headerPerf.data ?? [];
    const spend = rows.reduce((sum, r) => sum + (r.spend_7d ?? 0), 0);
    const ctrRows = rows.filter((r) => typeof r.ctr_7d === "number");
    const avgCtr =
      ctrRows.length > 0
        ? ctrRows.reduce((s, r) => s + (r.ctr_7d ?? 0), 0) / ctrRows.length
        : null;
    return { spend, avgCtr, count: rows.length };
  }, [headerPerf.data]);

  const backlogStats = useMemo(() => {
    const completed = headerCompleted.data ?? [];
    const live = completed.filter((r) => r.status === "live").length;
    const awaiting = completed.filter(
      (r) => r.status === "planned" && r.generation_status === "completed",
    ).length;
    const inFlight = headerInProcess.data?.length ?? 0;
    return { live, awaiting, inFlight };
  }, [headerCompleted.data, headerInProcess.data]);

  const handleTabChange = (next: string) => {
    const coerced = coerceTab(next);
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.set("tab", coerced);
        return params;
      },
      { replace: true },
    );
  };

  const handleViewModeChange = (next: BacklogViewMode) => {
    setSearchParams(
      (prev) => {
        const params = new URLSearchParams(prev);
        params.set("view", next);
        return params;
      },
      { replace: true },
    );
  };

  useEffect(() => {
    if (authLoading) return;
    if (!user) {
      navigate("/auth");
      return;
    }

    const checkAccess = async () => {
      // Single source of truth: is_ads_authorized() — true if the email is
      // in admin_ads_allowed_emails (founder/team grants) OR is an active
      // studio-tier subscriber. SECURITY INVOKER + RLS keep this safe to
      // call as the authed user.
      const email = user.email?.toLowerCase();
      if (!email) {
        navigate("/home");
        return;
      }
      const { data: authorized, error } = await supabase.rpc(
        "is_ads_authorized",
        { p_email: email },
      );

      if (error || !authorized) {
        navigate("/home");
        return;
      }
      setIsAdmin(true);
    };

    checkAccess();
  }, [user, navigate, authLoading]);

  if (isAdmin === null) {
    return (
      <DefaultLayout title="Meta Ads" description="FaceForward.ai Meta Ads Dashboard">
        <div className="flex items-center justify-center min-h-[70vh] bg-white">
          <Loader2 className="h-8 w-8 animate-spin text-magenta-600" />
        </div>
      </DefaultLayout>
    );
  }

  return (
    <DefaultLayout title="Meta Ads" description="FaceForward.ai Meta Ads Dashboard">
      <div className="min-h-screen bg-white font-jakarta">
        <div className="max-w-[1400px] mx-auto px-4 py-6">
          {/* Header - PageHeadV2 shape matches /autopilot/:id/content */}
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3 }}
            className="pb-5"
          >
            <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-4 md:gap-6">
              <div className="min-w-0">
                <div className="text-[11px] font-bold tracking-[0.1em] uppercase text-magenta mb-1.5">
                  Ads Dashboard
                </div>
                <h1 className="m-0 text-[22px] md:text-[28px] font-extrabold text-deepblue tracking-[-0.025em] leading-[1.1]">
                  {activeTab === "performance" ? "Performance" : "Backlog"}
                </h1>
                <div className="text-[14px] text-muted-ink mt-1.5 max-w-[680px] leading-[1.5]">
                  {activeTab === "performance" ? (
                    <span className="flex items-center flex-wrap gap-x-3 gap-y-1">
                      <span>
                        <strong className="text-magenta">
                          ${perfStats.spend.toLocaleString(undefined, { maximumFractionDigits: 0 })}
                        </strong>{" "}
                        spend (7d)
                      </span>
                      <span>·</span>
                      <span>
                        <strong className="text-deepblue">
                          {perfStats.avgCtr !== null
                            ? `${perfStats.avgCtr.toFixed(2)}%`
                            : "—"}
                        </strong>{" "}
                        avg CTR
                      </span>
                      <span>·</span>
                      <span>
                        <strong className="text-ink-2">{perfStats.count}</strong>{" "}
                        {perfStats.count === 1 ? "ad" : "ads"} with data
                      </span>
                    </span>
                  ) : (
                    <span className="flex items-center flex-wrap gap-x-3 gap-y-1">
                      <span>
                        <strong className="text-success-1">{backlogStats.live}</strong> live
                      </span>
                      <span>·</span>
                      <span>
                        <strong className="text-magenta">{backlogStats.awaiting}</strong>{" "}
                        awaiting launch
                      </span>
                      <span>·</span>
                      <span>
                        <strong className="text-deepblue">{backlogStats.inFlight}</strong>{" "}
                        generating
                      </span>
                    </span>
                  )}
                </div>
              </div>

              {/* Performance / Backlog segmented control — matches the
                  Calendar / Pipeline toggle on /autopilot/:id/content.
                  On mobile it spans the full row and each chip grows (flex-1)
                  so both tap targets are ≥44px wide, then snaps back to a
                  compact pill at md+ where there's room. */}
              <div className="flex gap-1 bg-canvas-2 p-1 rounded-[10px] w-full md:w-auto self-stretch md:self-end">
                <button
                  type="button"
                  onClick={() => handleTabChange("performance")}
                  className={cn(
                    "flex-1 md:flex-initial flex items-center justify-center gap-1.5 px-3.5 py-2 md:py-1.5 rounded-[7px] text-[13px] font-semibold transition-all min-h-[40px] md:min-h-0",
                    activeTab === "performance"
                      ? "bg-white text-deepblue shadow-[0_1px_2px_rgba(13,37,87,0.08)]"
                      : "bg-transparent text-muted-ink hover:text-ink-2",
                  )}
                >
                  <BarChart3 className="w-3.5 h-3.5" /> Performance
                </button>
                <button
                  type="button"
                  onClick={() => handleTabChange("backlog")}
                  className={cn(
                    "flex-1 md:flex-initial flex items-center justify-center gap-1.5 px-3.5 py-2 md:py-1.5 rounded-[7px] text-[13px] font-semibold transition-all min-h-[40px] md:min-h-0",
                    activeTab === "backlog"
                      ? "bg-white text-deepblue shadow-[0_1px_2px_rgba(13,37,87,0.08)]"
                      : "bg-transparent text-muted-ink hover:text-ink-2",
                  )}
                >
                  <Workflow className="w-3.5 h-3.5" /> Backlog
                </button>
              </div>
            </div>
          </motion.div>

          {activeTab === "performance" ? (
            <PerformanceTab />
          ) : (
            <BacklogTab
              viewMode={backlogViewMode}
              onViewModeChange={handleViewModeChange}
            />
          )}
        </div>
      </div>
    </DefaultLayout>
  );
}
