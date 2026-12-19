import { Cell, For, onSetup } from 'retend';
import {
  ArrowUpRightIcon,
  BookOpenIcon,
  ChevronDownIcon,
  CombineIcon,
  GithubIcon,
  Grid2x2Icon,
  LayersIcon,
  NpmIcon,
  PlayIcon,
  RadioIcon,
  RefreshCwIcon,
  SquareDashedIcon,
  WaypointsIcon,
} from '@/components/Icons';
import { InstallButton } from '@/components/InstallButton';
import { MethodRow } from '@/components/MethodRow';
import { Stepper } from '@/components/Stepper';
import { REFERENCE_GROUPS } from '@/data/reference';

const SECTIONS = [
  { id: 'values', label: 'Reactivity' },
  { id: 'listening', label: 'Listeners' },
  { id: 'async', label: 'Async cells' },
  { id: 'tasks', label: 'Tasks' },
  { id: 'together', label: 'Composites' },
  { id: 'batching', label: 'Batching' },
  { id: 'cleanup', label: 'Contexts' },
  { id: 'reference', label: 'API reference' },
] as const;

const numberFormat = new Intl.NumberFormat('en-US', {
  maximumFractionDigits: 2,
});

function formatValue(n: number) {
  return numberFormat.format(n);
}

function ExternalLinks() {
  return (
    <ul>
      <li>
        <a
          href="https://github.com/adebola-io/cells"
          rel="noopener noreferrer"
        >
          <GithubIcon />
          GitHub
        </a>
      </li>
      <li>
        <a
          href="https://www.npmjs.com/package/@adbl/cells"
          rel="noopener noreferrer"
        >
          <NpmIcon />
          npm
        </a>
      </li>
      <li>
        <a href="https://retend.dev" rel="noopener noreferrer">
          <ArrowUpRightIcon />
          retend
        </a>
      </li>
    </ul>
  );
}

export function HomePage() {
  const activeSection = Cell.source<string>('values');
  const mobileMenuRef = Cell.source<HTMLDetailsElement | null>(null);

  // Live reactive example driven by real Cells
  const price = Cell.source(4500);
  const plates = Cell.source(3);
  const people = Cell.source(3);
  const previousEach = Cell.source(6750);

  const bill = Cell.derived(() => price.get() * plates.get());
  const each = Cell.derived(() => bill.get() / people.get());

  const formattedPrice = Cell.derived(() => formatValue(price.get()));
  const formattedBill = Cell.derived(() => formatValue(bill.get()));
  const formattedEach = Cell.derived(() => formatValue(each.get()));
  const formattedWas = Cell.derived(
    () => `was ${formatValue(previousEach.get())}`
  );

  const handlePeopleChange = () => {
    previousEach.set(each.peek());
  };

  const handleNavClick = (id: string) => {
    activeSection.set(id);
    const details = mobileMenuRef.peek();
    if (details) details.open = false;
  };

  onSetup(() => {
    if (
      typeof window === 'undefined' ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting && entry.target.id) {
            activeSection.set(entry.target.id);
          }
        }
      },
      { rootMargin: '-15% 0px -70% 0px', threshold: 0 }
    );

    const elements = SECTIONS.map((s) => document.getElementById(s.id)).filter(
      (el): el is HTMLElement => el !== null
    );
    for (const el of elements) observer.observe(el);

    return () => observer.disconnect();
  });

  const renderSectionLinks = () => (
    <ul>
      {For(SECTIONS, (section) => {
        const isCurrent = Cell.derived(() =>
          activeSection.get() === section.id ? 'true' : undefined
        );
        return (
          <li>
            <a
              href={`#${section.id}`}
              aria-current={isCurrent}
              onClick={() => handleNavClick(section.id)}
            >
              {section.label}
            </a>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div class="page">
      <nav class="side" aria-label="Contents">
        {renderSectionLinks()}
        <ExternalLinks />
      </nav>

      <nav class="bar" aria-label="Contents">
        <details ref={mobileMenuRef}>
          <summary>
            Contents
            <ChevronDownIcon />
          </summary>
          {renderSectionLinks()}
        </details>
        <ExternalLinks />
      </nav>

      <main>
        <header>
          <h1>
            <Grid2x2Icon />
            cells
          </h1>
          <p>
            Fine-grained reactive state for JavaScript with built-in async
            primitives. Dependencies track automatically, stale runs cancel via{' '}
            <code>AbortSignal</code>, and updates stay glitch-free.
          </p>
          <InstallButton />
        </header>

        <section id="values">
          <h2>
            <WaypointsIcon />
            Reactivity
          </h2>
          <p>
            A source cell holds mutable state. A derived cell computes its value
            from other cells and only recomputes when a dependency it read
            changes. Updating <code>people</code> from 2 to 3 recalculates{' '}
            <code>each</code> without re-running <code>bill</code>.
          </p>
          <div
            class="ex"
            role="group"
            aria-label="Splitting a bill, with the value each line holds"
          >
            <div class="ln">
              <code>
                <s>import</s> {'{ Cell }'} <s>from</s> &quot;@adbl/cells&quot;;
              </code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>
                <s>const</s> price = Cell.source(4500);
              </code>
              <span class="o">{formattedPrice}</span>
            </div>
            <div class="ln">
              <code>
                <s>const</s> plates = Cell.source(3);
              </code>
              <span class="o">{plates}</span>
            </div>
            <div class="ln">
              <code>
                <s>const</s> people = Cell.source(2);
              </code>
              <span class="o">
                <Stepper value={people} onChange={handlePeopleChange} />
              </span>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>
                <s>const</s> bill = Cell.derived(() =&gt; price.get() *
                plates.get());
              </code>
              <span class="o">
                {formattedBill} <s>cached</s>
              </span>
            </div>
            <div class="ln">
              <code>
                <s>const</s> each = Cell.derived(() =&gt; bill.get() /
                people.get());
              </code>
              <span class="o">
                <mark>{formattedEach}</mark>
                <s>{formattedWas}</s>
              </span>
            </div>
          </div>
          <p>
            No dependency arrays. Any cell read with <code>get()</code> inside a
            derivation is tracked automatically.
          </p>
        </section>

        <section id="listening">
          <h2>
            <RadioIcon />
            Listeners
          </h2>
          <p>
            Subscribe to changes with <code>listen()</code> to run side effects
            such as DOM updates or logging. It returns an unsubscribe function.
          </p>
          <div class="ex" role="group" aria-label="Listening to a cell">
            <div class="ln">
              <code>
                <s>const</s> stop = each.listen((amount) =&gt; {'{'}
              </code>
            </div>
            <div class="ln">
              <code class="deep">{'  label.textContent = amount;'}</code>
            </div>
            <div class="ln">
              <code>{'});'}</code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>people.set(4);</code>
              <span class="o">label → 3375</span>
            </div>
            <div class="ln">
              <code>stop();</code>
            </div>
            <div class="ln">
              <code>people.set(5);</code>
              <span class="o">still 3375</span>
            </div>
          </div>
          <p>
            <code>listen()</code> fires on future changes only. Use{' '}
            <code>runAndListen()</code> to invoke the callback immediately with
            the current value as well.
          </p>
        </section>

        <section id="async">
          <h2>
            <RefreshCwIcon />
            Async cells
          </h2>
          <p>
            <code>Cell.derivedAsync()</code> creates an async derived value with
            built-in race-condition handling. If a tracked dependency changes
            while a run is in flight, its <code>AbortSignal</code> aborts and a
            new run starts so stale responses never overwrite newer ones.
          </p>
          <div
            class="ex"
            role="group"
            aria-label="A search that cancels its older requests"
          >
            <div class="ln">
              <code>
                <s>const</s> search = Cell.source(&quot;&quot;);
              </code>
            </div>
            <div class="ln">
              <code>
                <s>const</s> places = Cell.derivedAsync(<s>async</s> (get,
                signal) =&gt; {'{'}
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>const</s> url = `/places?q=${'{get(search)}'}`;
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>const</s> response = <s>await</s> fetch(url, {'{ signal }'});
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>return</s> response.json();
              </code>
            </div>
            <div class="ln">
              <code>{'});'}</code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>search.set(&quot;lag&quot;);</code>
              <span class="o">
                <s>aborted</s>
              </span>
            </div>
            <div class="ln">
              <code>search.set(&quot;lago&quot;);</code>
              <span class="o">
                <s>aborted</s>
              </span>
            </div>
            <div class="ln">
              <code>search.set(&quot;lagos&quot;);</code>
              <span class="o">
                <mark>38 results</mark>
              </span>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>places.pending.get();</code>
              <span class="o">false</span>
            </div>
            <div class="ln">
              <code>places.error.get();</code>
              <span class="o">null</span>
            </div>
          </div>
          <p>
            <code>pending</code> and <code>error</code> are reactive cells
            themselves, so you can bind them to loading states or derive further
            values from them.
          </p>
        </section>

        <section id="tasks">
          <h2>
            <PlayIcon />
            Tasks
          </h2>
          <p>
            Use <code>Cell.task()</code> for on-demand async actions such as
            form submissions or mutations. A task only runs when you call{' '}
            <code>runWith()</code>, and aborts any previous in-flight run
            automatically.
          </p>
          <div class="ex" role="group" aria-label="Saving a form">
            <div class="ln">
              <code>
                <s>const</s> save = Cell.task(<s>async</s> (form, signal) =&gt;{' '}
                {'{'}
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>const</s> options = {'{ method: "POST", body: form, signal }'}
                ;
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>const</s> response = <s>await</s> fetch(&quot;/save&quot;,
                options);
              </code>
            </div>
            <div class="ln">
              <code class="deep">
                {'  '}
                <s>return</s> response.json();
              </code>
            </div>
            <div class="ln">
              <code>{'});'}</code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>
                save.pending.listen((saving) =&gt; (button.disabled = saving));
              </code>
              <span class="o">true → false</span>
            </div>
            <div class="ln">
              <code>
                <s>await</s> save.runWith(form);
              </code>
              <span class="o">{'{ ok: true }'}</span>
            </div>
          </div>
        </section>

        <section id="together">
          <h2>
            <CombineIcon />
            Composites
          </h2>
          <p>
            <code>Cell.composite()</code> synchronizes multiple cells as a
            single unit. None of its values resolve until every input settles,
            preventing partial UI updates.
          </p>
          <div
            class="ex"
            role="group"
            aria-label="Two requests released at the same time"
          >
            <div class="ln">
              <code>
                <s>const</s> profile = Cell.derivedAsync(loadProfile);
              </code>
              <span class="o">
                120 ms <s>waiting</s>
              </span>
            </div>
            <div class="ln">
              <code>
                <s>const</s> posts = Cell.derivedAsync(loadPosts);
              </code>
              <span class="o">480 ms</span>
            </div>
            <div class="ln">
              <code>
                <s>const</s> page = Cell.composite({'{ profile, posts }'});
              </code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>
                <s>await</s> page.values.profile.get();
              </code>
              <span class="o">resolves at 480 ms</span>
            </div>
            <div class="ln">
              <code>
                <s>await</s> page.values.posts.get();
              </code>
              <span class="o">resolves at 480 ms</span>
            </div>
          </div>
        </section>

        <section id="batching">
          <h2>
            <LayersIcon />
            Batching
          </h2>
          <p>
            <code>Cell.batch()</code> groups multiple writes and defers
            downstream updates until the callback finishes, so derived cells and
            listeners run once against the final state.
          </p>
          <div class="ex" role="group" aria-label="Three changes, one update">
            <div class="ln">
              <code>Cell.batch(() =&gt; {'{'}</code>
            </div>
            <div class="ln">
              <code class="deep">{'  price.set(5000);'}</code>
            </div>
            <div class="ln">
              <code class="deep">{'  plates.set(4);'}</code>
            </div>
            <div class="ln">
              <code class="deep">{'  people.set(8);'}</code>
            </div>
            <div class="ln">
              <code>{'});'}</code>
              <span class="o">each runs once</span>
            </div>
          </div>
        </section>

        <section id="cleanup">
          <h2>
            <SquareDashedIcon />
            Contexts
          </h2>
          <p>
            Derived cells stay strongly referenced by their sources so updates
            stay deterministic. Scope dynamic derivations and listeners to a{' '}
            <code>LocalContext</code> to dispose of them together when a view
            unmounts.
          </p>
          <div
            class="ex"
            role="group"
            aria-label="Removing a screen’s listeners"
          >
            <div class="ln">
              <code>
                <s>const</s> screen = Cell.context();
              </code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>Cell.runWithContext(screen, () =&gt; {'{'}</code>
            </div>
            <div class="ln">
              <code class="deep">{'  each.listen(showAmount);'}</code>
            </div>
            <div class="ln">
              <code>{'});'}</code>
            </div>
            <div class="ln">
              <code>&nbsp;</code>
            </div>
            <div class="ln">
              <code>screen.destroy();</code>
              <span class="o">listeners disposed</span>
            </div>
          </div>
        </section>

        <section id="reference">
          <h2>
            <BookOpenIcon />
            API reference
          </h2>
          {For(REFERENCE_GROUPS, (group) => (
            <>
              <h3>{group.title}</h3>
              <ul>
                {For(group.items, (item) => (
                  <li>
                    <MethodRow name={item.name} note={item.note} />
                  </li>
                ))}
              </ul>
            </>
          ))}
        </section>
      </main>
    </div>
  );
}
