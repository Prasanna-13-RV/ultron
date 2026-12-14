import { activeNav, formatBadge, navLabel, NAV_ITEMS, type NavId, type Route } from "../lib/nav";
import { Icon } from "./icons";

export function BottomNav({ route, counts }: { route: Route; counts: Partial<Record<NavId, number>> }) {
  const active = activeNav(route);
  return (
    <nav className="bottom-nav" aria-label="Main">
      <ul>
        {NAV_ITEMS.map((item) => {
          const n = counts[item.id] ?? 0;
          const badge = formatBadge(n);
          const on = active === item.id;
          return (
            <li key={item.id}>
              <a
                href={item.href}
                className={`nav-item${on ? " on" : ""}${n > 0 ? " alert" : ""}`}
                aria-current={on ? "page" : undefined}
                aria-label={navLabel(item, counts)}
              >
                <span className="nav-ico">
                  <Icon name={item.id} size={22} />
                  {badge && <span className="nav-badge mono" aria-hidden="true">{badge}</span>}
                </span>
                <span className="nav-label" aria-hidden="true">{item.label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
