// A machine's plan windows, on its group's header (views/now/controls GroupHead): per provider, its logo and each window as "7d
// 81% used" (orange from 75 %, red from 90 %, limits.ts), then when it resets, muted; or, where its pace so far uses it up before
// that, when it runs out ("runs out ~14:30", orange). A stale reading is muted whole and says when it was taken ("as of 14:05").
// The line has room for one of the three, and beside "runs out" not for "used" too: the title says it all. Nothing when the
// machine reports none.
import { limitFigure, limitLevel, limitWords, paceWords, resetWords, staleWords } from "../limits";
import { providerInfo } from "../provider";
import type { MachineView } from "../types";
import { Unknown } from "../ui/Unknown";
import "./chips.css";

export function PlanWindows({ m, now }: { m: MachineView; now: number }) {
  const reported = m.rateLimits.filter((p) => p.limits.length > 0);
  if (reported.length === 0) return null;
  return (
    <span className="pw">
      {reported.map((p) => {
        const { Logo, name } = providerInfo(p.provider);
        return (
          <span key={p.provider} className="pw-provider">
            <Logo />
            <span className="ui-vh">{name}</span>
            {p.limits.map((l) => {
              const stale = staleWords(l, now);
              const pace = paceWords(l, now);
              const reset = resetWords(l, now);
              return (
                <span key={l.kind} className="pw-win" data-stale={stale ? true : undefined} title={`${name} ${limitWords(l, p.provider, now)}`}>
                  <span className="pw-pct" data-level={stale ? undefined : limitLevel(l.percentUsed)}>
                    {pace ? limitFigure(l).replace(" used", "") : limitFigure(l)}
                  </span>
                  <span className={pace ? "pw-pace" : undefined}>{stale ?? pace ?? reset ?? <Unknown reason="Reset not reported" />}</span>
                </span>
              );
            })}
          </span>
        );
      })}
    </span>
  );
}
