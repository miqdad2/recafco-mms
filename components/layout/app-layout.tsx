import { UploadRecovery } from "@/components/files/upload-recovery";
import Link from "next/link";
import { Inter } from "next/font/google";
import { Suspense } from "react";
import {
  LogOut,
} from "lucide-react";

import { signOutAction } from "@/app/actions/auth";
import { BrandLogo } from "@/components/layout/brand-logo";
import { MobileNavigation } from "@/components/layout/mobile-navigation";
import { type NavIconKey } from "@/components/layout/nav-link";
import { CollapsibleNav, type CollapsibleNavGroup } from "@/components/layout/collapsible-nav";
import { NavigationHistoryTracker } from "@/components/layout/page-back-button";
import { LiveTopClock } from "@/components/layout/live-top-clock";
import { NotificationBell } from "@/components/notifications/notification-bell";
import { NotificationToastCenter } from "@/components/notifications/notification-toast-center";
import { CriticalWorkflowPopup } from "@/components/notifications/critical-workflow-popup";
import { RealtimeConnectionProvider } from "@/components/realtime/realtime-connection-provider";
import { ActionToast } from "@/components/ui/action-toast";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import { requireUser, type CurrentUserContext } from "@/lib/auth/context";
import { canManageAssetLocations, canManageAssets, canManageJobCardIndirectCostSetting } from "@/lib/security/permissions";
import { initials } from "@/lib/utils";
import type { PermissionKey } from "@/types/database";

const sidebarFont = Inter({ subsets: ["latin"], weight: ["400", "500", "600", "700"] });

type NavItem = {
  href: string;
  label: string;
  iconKey: NavIconKey;
  permission?: PermissionKey;
  superAdminOnly?: boolean;
  // Job Card Indirect Cost Sidebar Visibility Unit 10G.72D, Task 2 — this one
  // item's visibility can't be expressed as a single PermissionKey string:
  // its real gate (canManageJobCardIndirectCostSetting) is Super Admin always,
  // or IT Admin/Maintenance Manager only when canViewCosts also passes. When
  // set, canSee() below calls that function instead of the plain
  // permission-slug check.
  customGate?: "jobCardIndirectCost" | "assetLocations";
};

type NavGroup = {
  label: string | null;
  items: NavItem[];
};

// ── CEO ────────────────────────────────────────────────────────────────────────

const ceoNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: "Executive",
    items: [
      { href: "/ceo/approvals",            label: "CEO Approvals",          iconKey: "Landmark",       permission: "ceo.approve" },
      { href: "/maintenance/work-orders",  label: "Executive Job Cards",    iconKey: "ClipboardList",  permission: "work_orders.view" },
      { href: "/assets",                   label: "Asset & Parts Risk",     iconKey: "Gauge",          permission: "assets.view" },
      { href: "/purchase/requests",        label: "Purchase",               iconKey: "ShoppingCart",   permission: "purchase_requests.view" },
      { href: "/reports",                  label: "Executive Reports",      iconKey: "BarChart3",      permission: "reports.view" },
      { href: "/notifications",            label: "Notifications",          iconKey: "Bell",           permission: "notifications.view" }
    ]
  }
];

// ── Super Admin ────────────────────────────────────────────────────────────────

const navigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      { href: "/maintenance/daily-activity", label: "Daily Activity",          iconKey: "Activity",      permission: "work_orders.view" },
      { href: "/maintenance/work-orders",  label: "Job Cards",                 iconKey: "ClipboardList", permission: "work_orders.view" },
      { href: "/store/parts-requests",     label: "Materials Requests",        iconKey: "ShoppingCart",  permission: "parts_requests.view" },
      { href: "/store/offline-inventory",  label: "Inventory Control", iconKey: "ArrowDownUp",   permission: "parts.view" },
      { href: "/assets/service-contracts", label: "Service Contracts & Warranty", iconKey: "FileText",      permission: "assets.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/assets",                        label: "Assets & Equipment", iconKey: "Gauge",      permission: "assets.view" },
      { href: "/maintenance/assignments",        label: "Worker Activity",     iconKey: "Wrench",     permission: "work_orders.assign" },
      { href: "/admin/worker-profiles",         label: "Worker Profiles",     iconKey: "Users",      permission: "work_orders.assign" },
      { href: "/reports",                       label: "Reports",             iconKey: "BarChart3",  permission: "reports.view" },
      { href: "/notifications",                 label: "Notifications",       iconKey: "Bell",       permission: "notifications.view" },
      { href: "/admin/users",                   label: "Users",               iconKey: "Users",      permission: "admin.users.manage" },
      { href: "/admin/settings",                label: "Settings",            iconKey: "Settings",   permission: "admin.settings.manage" },
      { href: "/admin/settings/asset-categories", label: "Asset Categories", iconKey: "Layers",     permission: "assets.manage" },
      { href: "/asset-locations",               label: "Site Locations",      iconKey: "MapPin",     customGate: "assetLocations" },
      { href: "/admin/audit-logs",              label: "Audit Logs",          iconKey: "Activity",   permission: "admin.audit_logs.view" },
      { href: "/admin/system-health",           label: "System Health",       iconKey: "HeartPulse", permission: "admin.system_health.view" }
    ]
  }
];

// ── Maintenance Manager ────────────────────────────────────────────────────────

const maintenanceManagerNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      // Simplified Workflow Correction Unit Task 1: "Materials Requests"
      // restored to Supervisor/Manager's nav — requested materials must stay
      // visible/trackable on their own page (Receive Materials happens
      // there), not only inside the Job Card.
      { href: "/maintenance/daily-activity", label: "Daily Activity",          iconKey: "Activity",      permission: "work_orders.view" },
      { href: "/maintenance/work-orders",  label: "Job Cards",                 iconKey: "ClipboardList", permission: "work_orders.view" },
      { href: "/store/parts-requests",     label: "Materials Requests",        iconKey: "ShoppingCart",  permission: "parts_requests.view" },
      { href: "/store/offline-inventory",  label: "Inventory Control", iconKey: "ArrowDownUp",   permission: "parts.view" },
      { href: "/assets/service-contracts", label: "Service Contracts & Warranty", iconKey: "FileText",      permission: "assets.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/assets",                  label: "Assets & Equipment", iconKey: "Gauge",     permission: "assets.view" },
      { href: "/maintenance/assignments", label: "Worker Activity",     iconKey: "Wrench",    permission: "work_orders.assign" },
      { href: "/admin/worker-profiles",   label: "Worker Profiles",     iconKey: "Users",     permission: "work_orders.assign" },
      { href: "/reports",                 label: "Reports",             iconKey: "BarChart3", permission: "reports.view" },
      // Job Card Indirect Cost Sidebar Visibility Unit 10G.72D, Task 1/2 —
      // stable sidebar path to the dedicated setting page (Unit 10G.72B),
      // alongside the existing Dashboard quick action (Unit 10G.72C, renamed
      // this unit). Gated by customGate: "jobCardIndirectCost" instead of a
      // plain permission string, so it never shows for a Manager who lacks
      // canViewCosts even though every Manager sees this same array.
      { href: "/admin/settings/job-card-cost", label: "Job Card Indirect Cost", iconKey: "Wallet", customGate: "jobCardIndirectCost" },
      // Site Locations (Send to Site dropdown) — Manager / Super Admin only (canManageAssetLocations).
      { href: "/asset-locations",         label: "Site Locations",      iconKey: "MapPin",    customGate: "assetLocations" },
      { href: "/notifications",           label: "Notifications",       iconKey: "Bell",      permission: "notifications.view" }
    ]
  }
];

// ── Store Keeper ───────────────────────────────────────────────────────────────
// Simplified Job Card Approval Workflow Unit Task 6: Store has left the
// active workflow (no Job Card approval/materials gate depends on Store any
// more). Store Keeper can still log in, but its nav now shows only Inventory
// Control (sidebar label — Data Entry Dashboard Simplification Unit 10G.10,
// Task 3; the page itself is still titled "Offline Inventory Control") —
// Materials Requests / Send Materials / Sent Materials / Inventory Check are
// all removed from the sidebar. None of those routes are deleted; they
// remain reachable by direct URL (still permission-gated) for anyone who
// needs historical/print access.

const storeKeeperNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      { href: "/store/offline-inventory", label: "Inventory Control", iconKey: "ArrowDownUp", permission: "parts.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/notifications", label: "Notifications", iconKey: "Bell",    permission: "notifications.view" }
    ]
  }
];

// ── Technician ─────────────────────────────────────────────────────────────────
// Technician Dashboard and My Jobs Workflow Alignment Unit Task 2: the
// generic "Job Cards" link (/maintenance/work-orders — the office/desk list
// with KPI cards, tabs, and filters built for Manager/Engineer/Data Entry)
// was dropped in favor of the one mobile-friendly job list Technician
// actually needs, renamed from "Technician" to "My Jobs" since the old label
// just duplicated the role name without saying what the link does.
//
// Technician Materials Request Access Cleanup: the standalone "Materials
// Requests" nav entry (the full company-wide queue at /store/parts-requests)
// was removed too — it's built for Data Entry/Engineer/Manager/Store, not a
// technician in the field. Technician still requests extra materials, but
// only from inside an assigned/in-progress Job Card (the embedded "Request
// Extra Materials" form on /technician/jobs/[id]), never from a standalone
// list page. Data Entry/Engineer/Manager/Store's own nav arrays are
// untouched.

const technicianNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/technician/jobs", label: "My Jobs",       iconKey: "Wrench", permission: "technician.jobs.view" },
      { href: "/notifications",   label: "Notifications", iconKey: "Bell",   permission: "notifications.view" }
    ]
  }
];

// ── Maintenance Engineer ─────────────────────────────────────────────────────

// Simplified Job Card Approval Workflow Unit Task 6: Engineer is not one of
// the three active roles in the new simplified flow (Data Entry,
// Supervisor/Manager, Super Admin) — the review step it used to perform is
// no longer required. Its permissions are left untouched (not revoked), but
// its nav is trimmed to a minimal read-only view: Job Cards + Assets only.
const maintenanceEngineerNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      { href: "/maintenance/daily-activity", label: "Daily Activity", iconKey: "Activity", permission: "work_orders.view" },
      { href: "/maintenance/work-orders", label: "Job Cards", iconKey: "ClipboardList", permission: "work_orders.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/assets",        label: "Assets & Equipment", iconKey: "Gauge",     permission: "assets.view" },
      { href: "/reports",       label: "Reports",             iconKey: "BarChart3", permission: "reports.view" },
      { href: "/notifications", label: "Notifications",       iconKey: "Bell",      permission: "notifications.view" }
    ]
  }
];

// ── Viewer / Auditor ─────────────────────────────────────────────────────────
// Read-only role — every link below is gated by a view-only permission
// (assets.view, work_orders.view, parts_requests.view, reports.view), so no
// create/edit/approve entry point is ever exposed even if this group's items
// were somehow reused elsewhere.

const viewerAuditorNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      { href: "/maintenance/daily-activity", label: "Daily Activity",  iconKey: "Activity",      permission: "work_orders.view" },
      { href: "/maintenance/work-orders", label: "Job Cards",          iconKey: "ClipboardList", permission: "work_orders.view" },
      { href: "/store/parts-requests",    label: "Materials Requests", iconKey: "ShoppingCart",  permission: "parts_requests.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/assets",        label: "Assets & Equipment", iconKey: "Gauge",     permission: "assets.view" },
      { href: "/reports",       label: "Reports",             iconKey: "BarChart3", permission: "reports.view" },
      { href: "/notifications", label: "Notifications",       iconKey: "Bell",      permission: "notifications.view" }
    ]
  }
];

// ── Normal User (Maintenance Data Entry / Department Requester) ────────────────

// Simplified Workflow Correction Unit Task 1: "Materials Requests" restored —
// requested materials must stay visible/trackable on their own page.
const normalUserNavigationGroups: NavGroup[] = [
  {
    label: null,
    items: [
      { href: "/dashboard", label: "Dashboard", iconKey: "LayoutDashboard", permission: "dashboard.view" }
    ]
  },
  {
    label: null,
    items: [
      { href: "/maintenance/daily-activity", label: "Daily Activity",          iconKey: "Activity",      permission: "work_orders.view" },
      { href: "/maintenance/work-orders",  label: "Job Cards",                 iconKey: "ClipboardList", permission: "work_orders.view" },
      { href: "/store/parts-requests",     label: "Materials Requests",        iconKey: "ShoppingCart",  permission: "parts_requests.view" },
      { href: "/store/offline-inventory",  label: "Inventory Control", iconKey: "ArrowDownUp",   permission: "parts.view" },
      { href: "/assets/service-contracts", label: "Service Contracts & Warranty", iconKey: "FileText",      permission: "assets.view" }
    ]
  },
  {
    label: "Operations",
    items: [
      { href: "/assets",                  label: "Assets & Equipment", iconKey: "Gauge",     permission: "assets.view" },
      { href: "/maintenance/assignments", label: "Worker Activity",     iconKey: "Wrench",    permission: "work_orders.assign" },
      { href: "/admin/worker-profiles",   label: "Worker Profiles",     iconKey: "Users",     permission: "work_orders.assign" },
      { href: "/reports",                 label: "Reports",             iconKey: "BarChart3", permission: "reports.view" },
      { href: "/notifications",           label: "Notifications",       iconKey: "Bell",      permission: "notifications.view" }
    ]
  }
];

// ── Permission filter ──────────────────────────────────────────────────────────

function canSee(context: CurrentUserContext, item: NavItem) {
  if (item.superAdminOnly) return context.role?.slug === "super_admin";
  if (item.customGate === "jobCardIndirectCost") return canManageJobCardIndirectCostSetting(context);
  if (item.customGate === "assetLocations") return canManageAssetLocations(context);
  const permission = item.permission;
  // Asset management links follow the Assets module's own rule (Maintenance
  // Data Entry holds assets.manage but is view-only there).
  if (permission === "assets.manage") return canManageAssets(context);
  return !permission || context.role?.slug === "super_admin" || context.permissions.includes(permission);
}

// Data Entry Sidebar Reports/Notifications Disable Unit 10G.19: Maintenance
// Data Entry keeps `reports.view`/`notifications.view` (so both items still
// pass canSee() above and stay visible, and direct /reports or
// /notifications navigation still works — see the progress-tracker phase
// note for why that's an intentional, documented follow-up rather than a
// gap) — this only changes how the *sidebar entries themselves* render, by
// href, regardless of which array they came from. Every other role's items
// are untouched.
const DATA_ENTRY_DISABLED_HREFS = new Set(["/reports", "/notifications"]);
const DATA_ENTRY_DISABLED_LABEL = "Manager/Admin only";

// ── Layout ─────────────────────────────────────────────────────────────────────

export async function AppLayout({ children }: { children: React.ReactNode }) {
  const context = await requireUser();

  const roleSlug = context.role?.slug;
  const isCeo = roleSlug === "ceo_management";
  const isSuperAdmin = roleSlug === "super_admin";
  const isMaintenanceManager = roleSlug === "maintenance_manager";
  const isMaintenanceEngineer = roleSlug === "maintenance_engineer";
  const isStoreKeeper = roleSlug === "store_keeper";
  const isTechnician = roleSlug === "technician";
  const isViewerAuditor = roleSlug === "viewer_auditor";
  const isMaintenanceDataEntry = roleSlug === "maintenance_data_entry";

  // Simplified Job Card Approval Workflow Unit Task 6: Inventory Check was a
  // Store-approval-gate feature (E4 in the old flow); no longer injected into
  // Store Keeper's nav regardless of the inventory_check_enabled setting —
  // the setting/route/permission themselves are untouched, just unlinked.
  const activeStoreKeeperGroups = storeKeeperNavigationGroups;

  const groups = isCeo ? ceoNavigationGroups
    : isMaintenanceManager ? maintenanceManagerNavigationGroups
    : isMaintenanceEngineer ? maintenanceEngineerNavigationGroups
    : isStoreKeeper ? activeStoreKeeperGroups
    : isTechnician ? technicianNavigationGroups
    : isViewerAuditor ? viewerAuditorNavigationGroups
    : isSuperAdmin ? navigationGroups
    : normalUserNavigationGroups;

  const visibleGroups: CollapsibleNavGroup[] = groups
    .map((group) => ({
      ...group,
      items: group.items
        .filter((item) => canSee(context, item))
        .map((item) => {
          const disabled = isMaintenanceDataEntry && DATA_ENTRY_DISABLED_HREFS.has(item.href);
          return {
            href: item.href,
            label: item.label,
            iconKey: item.iconKey,
            disabled,
            disabledLabel: disabled ? DATA_ENTRY_DISABLED_LABEL : undefined,
          };
        }),
    }))
    .filter((group) => group.items.length > 0);

  const allVisibleItems = visibleGroups.flatMap((g) => g.items);

  return (
    // SSE Connection Consolidation Unit: single shared EventSource per tab,
    // wrapping everything that used to open its own — NotificationBell (via
    // NotificationLiveCount), NotificationToastCenter below, and any
    // <RealtimeRefresh /> rendered inside {children} on the current page.
    <RealtimeConnectionProvider userId={context.userId}>
      <div className="min-h-screen overflow-x-clip bg-[#F3F5F8] pb-[calc(5rem+env(safe-area-inset-bottom))] lg:pb-0">
        <aside
          className={`${sidebarFont.className} fixed inset-y-0 left-0 z-20 hidden w-64 flex-col border-r border-white/10 bg-[#081225] text-[#E8EDF5] lg:flex`}
        >
          <div className="flex flex-none items-center gap-3 border-b border-white/10 px-4 py-4">
            <BrandLogo variant="dark" size="sm" subtitle="Maintenance Management System" />
          </div>
          <nav className="flex-1 overflow-y-auto px-3 py-4" aria-label="Main navigation">
            <CollapsibleNav groups={visibleGroups} />
          </nav>
        </aside>

        <div className="lg:pl-64">
          <header className="sticky top-0 z-10 flex min-h-16 items-center justify-between gap-3 border-b border-[#DDE2EA] bg-white/95 px-3 backdrop-blur sm:px-6">
            {/* Top Navbar Clock Placement Unit 10G.20D, Task 1/3/8: lives in
                the shared app top bar (not the dashboard-only greeting
                header), so it's visible on every authenticated page — role
                badge/bell/user/logout stay on the right, untouched below. */}
            <LiveTopClock />
            <div className="flex min-w-0 items-center gap-2 sm:gap-3">
              <div className="hidden sm:block">
                <StatusBadge label={context.role?.name ?? "No role"} tone="blue" />
              </div>
              <NotificationBell userId={context.userId} />
              <Link href="/profile" className="hidden items-center gap-2 sm:flex">
                <span className="flex h-9 w-9 items-center justify-center rounded-md bg-[#2B2B2B] text-sm font-bold text-white">
                  {initials(context.profile.full_name)}
                </span>
                <span className="max-w-48 truncate text-sm font-semibold text-[#111827]">{context.profile.full_name}</span>
              </Link>
              <Link href="/profile" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[#2B2B2B] text-sm font-bold text-white sm:hidden" aria-label="Open profile">
                {initials(context.profile.full_name)}
              </Link>
              <form action={signOutAction}>
                <Button variant="secondary" className="px-3" title="Logout">
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  <span className="hidden sm:inline">Logout</span>
                </Button>
              </form>
            </div>
          </header>
          <main className="min-w-0"><UploadRecovery owner={context.userId}>{children}</UploadRecovery></main>
        </div>
        <Suspense fallback={null}>
          <ActionToast />
        </Suspense>
        {/* Per-tab list of visited pages for the page-header Back button. */}
        <Suspense fallback={null}>
          <NavigationHistoryTracker userId={context.userId} />
        </Suspense>
        <NotificationToastCenter userId={context.userId} />
        {/* Role-to-Role Critical Workflow Popup Unit 9G: mounted
            unconditionally, same as NotificationToastCenter above — for any
            role other than Data Entry/Manager this always resolves to no
            popup (checked server-side), so it's a no-op for everyone else. */}
        <CriticalWorkflowPopup />
        <MobileNavigation
          items={allVisibleItems.map(({ href, label, iconKey, disabled, disabledLabel }) => ({
            href,
            label,
            iconKey,
            disabled,
            disabledLabel,
          }))}
        />
      </div>
    </RealtimeConnectionProvider>
  );
}
