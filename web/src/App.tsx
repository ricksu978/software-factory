// The SPA's page once the shell has found a session and a user (redesign steps 8a and 8b): the header, then the page
// the address names (web/src/routes.ts). Each page draws from one read of the factory, and reads it again once a form
// it sent is accepted. Floor also follows the factory's events (step 8c, web/src/live.ts) and draws each read it hands
// back, so it stays live without reloading.
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { readActivity, readFloor, readItem, readPhase0, readTranscript, type Call, type FormName, type ItemData, type Submitted } from "./api.ts";
import { submitAnswer, submitFeatureChange, submitFloorControls, submitItemControls, submitRewriteAcceptance, submitRuleApproval, submitSignOff } from "./forms.ts";
import { readConfiguration } from "./api.ts";
import { submitSetting } from "./forms.ts";
import { Activity } from "./pages/Activity.tsx";
import { Configuration } from "./pages/Configuration.tsx";
import { emptiedOnAccept, startLiveFloor, type LiveClock, type LiveFloor } from "./live.ts";
import { Floor } from "./pages/Floor.tsx";
import { Phase0 } from "./pages/Phase0.tsx";
import { RunDetail } from "./pages/RunDetail.tsx";
import { Transcript } from "./pages/Transcript.tsx";
import { PATHS, routeOf } from "./routes.ts";

/** The viewer's own time zone, as their browser tells it, or UTC when it can't. */
const viewerZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** What a page holds: its data once read, why the read failed, and what the factory said about the last form sent. */
type Loaded<T> = { data?: T; error?: string; message?: string | null };

/** Reads a page's data once, and offers a way to take what a submit handler did. */
function useRead<T>(read: () => Promise<T>, key: string) {
  const [state, setState] = useState<Loaded<T>>({});
  useEffect(() => {
    let live = true;
    setState({});
    read().then((data) => live && setState({ data }), (e: unknown) => live && setState({ error: e instanceof Error ? e.message : String(e) }));
    return () => {
      live = false;
    };
    // `key` names what's read, so the read runs again only when that changes, not on every new `read` closure.
  }, [key]);
  const took = useCallback((sent: Promise<Submitted<T>>) => {
    sent.then((r) => setState((s) => r.outcome === "accepted" ? { data: r.data, message: null }
      : { ...s, message: r.outcome === "failed" ? r.message : `${r.field} can't be empty.` }),
    (e: unknown) => setState((s) => ({ ...s, message: `It wasn't sent: ${e instanceof Error ? e.message : String(e)}` })));
  }, []);
  return [state, took, setState] as const;
}

/** The browser's own clock and timers, for the live Floor. */
const browserClock: LiveClock = {
  now: () => new Date(),
  setTimeout: (fn, ms) => window.setTimeout(() => void fn(), ms),
  clearTimeout: (handle) => window.clearTimeout(handle as number),
};

function Shown<T>({ state, what, children }: { state: Loaded<T>; what: string; children: (data: T) => ReactNode }) {
  if (state.error) {
    return (
      <Alert variant="destructive">
        <AlertTitle>The {what} couldn't be read</AlertTitle>
        <AlertDescription>{state.error}</AlertDescription>
      </Alert>
    );
  }
  return state.data === undefined ? <p className="text-muted-foreground">{`Reading the ${what}…`}</p> : children(state.data);
}

function FloorPage({ call }: { call: Call }) {
  const [state, took, setState] = useRead(() => readFloor(call), "floor");
  const live = useRef<LiveFloor | undefined>(undefined);
  // Counts the Controls forms the factory accepted: each draws the form afresh, with its Reason field empty.
  const [sentForms, setSentForms] = useState(0);
  const loaded = state.data !== undefined;
  // Floor follows the events once it has drawn from its first read, and stops when the page goes.
  useEffect(() => {
    if (!loaded) return;
    const l = startLiveFloor({ call, clock: browserClock, onFloor: (data) => setState((s) => ({ ...s, data })) });
    live.current = l;
    return () => {
      l.stop();
      live.current = undefined;
    };
  }, [loaded, call, setState]);
  return (
    <Shown state={state} what="floor">
      {(data) => (
        <Floor
          data={data} zone={viewerZone()} now={new Date()} message={state.message}
          controlsKey={sentForms}
          onSubmit={(_f, b, v) => took(emptiedOnAccept(submitFloorControls(call, b, v), () => {
            setSentForms((n) => n + 1);
            live.current?.reasonField({ value: "", focused: false });
          }))}
          onReasonField={(f) => live.current?.reasonField(f)}
        />
      )}
    </Shown>
  );
}

const ITEM_FORMS: Record<FormName, (call: Call, item: ItemData, button: string, value: string) => Promise<Submitted<ItemData>>> = {
  Controls: submitItemControls, "Sign off": submitSignOff, Answer: submitAnswer, "Feature change": submitFeatureChange, "Rule approval": submitRuleApproval,
  "Rewrite acceptance": submitRewriteAcceptance,
};

function RunDetailPage({ call, id }: { call: Call; id: string }) {
  const [state, took] = useRead(() => readItem(call, id), `item ${id}`);
  return (
    <Shown state={state} what="item">
      {(data) => <RunDetail data={data} zone={viewerZone()} now={new Date()} message={state.message} onSubmit={(f, b, v) => took(ITEM_FORMS[f](call, data, b, v))} />}
    </Shown>
  );
}

function Phase0Page({ call }: { call: Call }) {
  const [state] = useRead(() => readPhase0(call), "phase0");
  return <Shown state={state} what="Phase 0 report">{(data) => <Phase0 data={data} />}</Shown>;
}

function ActivityPage({ call }: { call: Call }) {
  const [state] = useRead(() => readActivity(call), "activity");
  return <Shown state={state} what="activity log">{(data) => <Activity data={data} />}</Shown>;
}

/** The Configuration page (PBI 175): a change the factory saves draws the settings read again, with which one it saved. */
function ConfigurationPage({ call }: { call: Call }) {
  const [state, , setState] = useRead(() => readConfiguration(call), "configuration");
  const [notice, setNotice] = useState<string | null>(null);
  const onChange = (setting: string, value: string, reason: string) => {
    submitSetting(call, setting, value, reason).then((r) => {
      if (r.outcome === "accepted") {
        setState({ data: r.data.data, message: null });
        setNotice(r.data.notice);
      } else {
        setNotice(null);
        setState((s) => ({ ...s, message: r.outcome === "failed" ? r.message : `${r.field} can't be empty.` }));
      }
    }, (e: unknown) => setState((s) => ({ ...s, message: `It wasn't sent: ${e instanceof Error ? e.message : String(e)}` })));
  };
  return (
    <Shown state={state} what="configuration">
      {(data) => <Configuration data={data} message={state.message} notice={notice} onChange={onChange} />}
    </Shown>
  );
}

/** PBI 326: a stage attempt's transcript, read once. Opening the page again reads what the cell has uploaded since. */
function TranscriptPage({ call, id, stage, attempt }: { call: Call; id: string; stage: string; attempt: number }) {
  const [state] = useRead(() => readTranscript(call, id, stage, attempt), `transcript ${id} ${stage} ${attempt}`);
  return <Shown state={state} what="transcript">{(data) => <Transcript data={data} />}</Shown>;
}

function Page({ call, path }: { call: Call; path: string }) {
  const route = routeOf(path);
  if (route.page === "floor") return <FloorPage call={call} />;
  if (route.page === "item") return <RunDetailPage call={call} id={route.id} />;
  if (route.page === "transcript") return <TranscriptPage call={call} id={route.id} stage={route.stage} attempt={route.attempt} />;
  if (route.page === "phase0") return <Phase0Page call={call} />;
  if (route.page === "activity") return <ActivityPage call={call} />;
  if (route.page === "configuration") return <ConfigurationPage call={call} />;
  return (
    <Alert>
      <AlertTitle>No such page</AlertTitle>
      <AlertDescription><a className="text-primary underline-offset-4 hover:underline" href={PATHS.floor}>Floor</a> lists every item.</AlertDescription>
    </Alert>
  );
}

export function App({ call, path = "/" }: { call: Call; path?: string }) {
  const [subject, setSubject] = useState<string>();

  useEffect(() => {
    let live = true;
    call("/auth/session")
      .then(async (r) => {
        if (r.ok && live) setSubject(((await r.json()) as { subject: string }).subject);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [call]);

  return (
    <div className="min-h-screen bg-background text-foreground">
      <header className="flex items-center justify-between border-b px-6 py-3">
        <nav className="flex items-center gap-4">
          <span className="text-lg font-semibold">Software factory</span>
          <a className="underline-offset-4 hover:underline" href={PATHS.floor}>Floor</a>
        </nav>
        {subject && <Badge variant="secondary">Signed in as {subject}</Badge>}
      </header>
      <main className="mx-auto max-w-6xl p-6">
        <Page call={call} path={path} />
      </main>
    </div>
  );
}
