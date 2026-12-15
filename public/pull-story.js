import { activeSteps } from './pull-timeline.js';
import { anchorLabel } from './pull-diff.js';

export function createStory({ animateStart, story, pr, node, button, flow, ask, jump, update }) {
  const win = story.ownerDocument.defaultView;
  const motion = win.matchMedia('(prefers-reduced-motion: reduce)');
  const status = node('small', 'pr-state');
  status.setAttribute('role', 'status');
  const askAll = button('Ask', 'pr-btn', () => ask(null));
  const scrub = node('input', 'pr-scrub');
  scrub.type = 'range';
  scrub.min = '0';
  scrub.max = '0';
  scrub.value = '0';
  scrub.setAttribute('aria-label', 'Analysis timeline');
  const live = button('Live', 'pr-btn', () => {
    follow = true;
    browsing = false;
    draw(all.length);
  });
  const count = node('small', 'pr-count');
  const coverage = node('div', 'pr-coverage');
  const map = node('div', 'pr-map');
  const top = node('div', 'pr-progress');
  const warning = node('small', 'pr-warning');
  top.append(flow(status, askAll), warning, flow(scrub, count, live), coverage);
  story.append(top, map);
  const all = [];
  let read = [];
  let follow = true;
  let activeRoute = null;
  let selected = null;
  let first = true;
  let playing = false;
  let browsing = false;
  for (const event of ['wheel', 'touchstart', 'keydown', 'pointerdown'])
    map.addEventListener(event, () => {
      browsing = true;
    });

  const dots = pr.files.map((file, i) => {
    const dot = button('', 'pr-dot', () => jump({ file: i + 1 }));
    dot.title = file.path;
    dot.setAttribute('aria-label', file.path);
    coverage.append(dot);
    return dot;
  });
  function reveal(id) {
    const item = Array.from(map.querySelectorAll('[data-step]')).find((el) => el.dataset.step === id);
    if (item) {
      item.open = true;
      item.scrollIntoView({ block: 'nearest' });
    }
  }
  function draw(n, arriving = null) {
    const steps = activeSteps(all.slice(0, n));
    const oldScroll = map.scrollTop;
    const focus = story.ownerDocument.activeElement;
    const oldFocus = focus?.closest('[data-step]')?.dataset.step;
    const expanded = new Set([...map.querySelectorAll('details[open]')].map((el) => el.dataset.step));
    map.replaceChildren();
    scrub.value = String(n);
    count.textContent = n + ' / ' + all.length;
    live.disabled = follow && n === all.length;
    const anchors = steps.flatMap((step) => step.anchors ?? []);
    const cited = new Set(anchors.map((a) => a.file));
    const hunks = new Set(anchors.filter((a) => a.hunk).map((a) => a.file + '-' + a.hunk));
    const total = pr.files.reduce((sum, file) => sum + file.hunks.length, 0);
    const inspected = new Set(read);
    dots.forEach((dot, i) => {
      dot.classList.toggle('pr-read', inspected.has(i + 1));
      dot.classList.toggle('pr-cited', cited.has(i + 1));
    });
    map.append(
      node('small', 'pr-coverage-caption', `${inspected.size} files read · ${hunks.size} / ${total} hunks cited`),
    );
    const claims = steps.filter((step) => step.kind === 'claim');
    const concerns = steps.filter((step) => step.kind === 'concern');
    const routes = steps.filter((step) => step.kind === 'route');
    const overview = steps.find((step) => step.kind === 'overview');
    const route = routes.find((item) => item.id === activeRoute) ?? routes[0];
    if (overview) {
      const headline = node('div', 'pr-overview');
      headline.dataset.step = overview.id;
      headline.append(
        node('h2', '', overview.title),
        node('small', 'pr-kicker', 'Before'),
        node('p', '', overview.before),
        node('small', 'pr-kicker', 'After'),
        node('p', '', overview.after),
        button('Ask about this', 'pr-action', () => ask(overview)),
      );
      map.append(headline);
    }
    if (!n)
      map.append(
        node(
          'p',
          'pr-empty',
          read.length ? 'Reading ' + pr.files[read.at(-1) - 1].path : 'Waiting for the first step…',
        ),
      );
    function pin(item, stop = null, index = 0) {
      const card = node('details', 'pr-stop');
      card.dataset.step = item.id;
      card.open = expanded.has(item.id) || selected === item.id || (!browsing && item === arriving);
      const head = node('summary', '');
      const tag = node('small', 'pr-kicker', stop ? index + 1 + ' · ' + stop.verb : (item.layer ?? 'Finding'));
      head.append(tag, node('strong', '', item.title));
      const badge = node(
        'small',
        'pr-risk pr-risk-' + item.risk,
        [stop && item.layer, item.weight, item.basis, item.risk + ' risk'].filter(Boolean).join(' · '),
      );
      head.append(badge);
      card.append(head, node('p', '', item.why));
      for (const a of item.anchors) card.append(button('↳ ' + anchorLabel(pr, a), 'pr-evidence', () => jump(a)));
      card.append(button('Ask about this', 'pr-action', () => ask(item)));
      head.addEventListener('click', () => {
        if (!card.open) {
          selected = item.id;
          jump(item.anchors[0]);
        } else selected = null;
      });
      map.append(card);
    }
    if (route) {
      const choices = flow();
      for (const item of routes) {
        const b = button(item.title, 'pr-route', () => {
          activeRoute = item.id;
          draw(n, item);
        });
        b.setAttribute('aria-pressed', String(route === item));
        choices.append(b);
      }
      choices.dataset.step = route.id;
      map.append(
        choices,
        button('Ask about route', 'pr-action', () => ask(route)),
      );
      const lane = node('div', 'pr-lane');
      route.stops.forEach((stop) => {
        const claim = claims.find((item) => item.id === stop.claim);
        const station = button(stop.verb, 'pr-station', () => {
          jump(claim.anchors[0]);
          reveal(claim.id);
        });
        station.title = claim.title;
        lane.append(station);
      });
      map.append(lane);
      route.stops.forEach((stop, i) =>
        pin(
          claims.find((item) => item.id === stop.claim),
          stop,
          i,
        ),
      );
    }
    const rest = claims.filter((item) => !route?.stops.some((stop) => stop.claim === item.id));
    if (rest.length) map.append(node('h3', 'pr-kicker', route ? 'Other changes' : 'Changes'));
    rest.forEach((item) => pin(item));
    if (concerns.length) map.append(node('h3', 'pr-kicker', 'Findings'));
    concerns.forEach((item) => pin(item));
    update(steps, read, route);
    map.scrollTop = oldScroll;
    if (oldFocus)
      map.querySelector('[data-step="' + oldFocus + '"] :is(summary,button)')?.focus({ preventScroll: true });
    if (arriving && !motion.matches) {
      const arrival =
        arriving.kind === 'route'
          ? map.querySelector('.pr-lane')
          : map.querySelector('[data-step="' + arriving.id + '"]');
      if (arrival && !browsing && !story.hidden) map.scrollTop = Math.max(0, arrival.offsetTop - map.offsetTop - 12);
      arrival?.animate(
        [
          { opacity: 0, transform: 'translateY(10px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: 380, easing: 'ease-out' },
      );
      if (arriving.kind === 'route')
        for (const [i, station] of [...map.querySelectorAll('.pr-station')].entries())
          station.animate(
            [
              { opacity: 0, transform: 'scale(.85)' },
              { opacity: 1, transform: 'scale(1)' },
            ],
            { duration: 280, delay: 120 * i, fill: 'backwards' },
          );
    }
  }
  function play() {
    if (!story.isConnected || !follow || Number(scrub.value) >= all.length) {
      playing = false;
      return;
    }
    playing = true;
    const step = all[Number(scrub.value)];
    if (step.kind === 'route') activeRoute = step.id;
    draw(Number(scrub.value) + 1, step.kind === 'revise' ? step.step : step);
    win.setTimeout(play, step.kind === 'route' ? 1100 : 480);
  }
  scrub.addEventListener('input', () => {
    follow = scrub.value === scrub.max;
    draw(Number(scrub.value));
  });
  function receive(data) {
    status.textContent =
      data.status === 'working' ? '● Building' : data.status === 'complete' ? '✓ Complete' : data.status;
    warning.textContent =
      data.error ??
      (data.status === 'incomplete' ? 'Worker ended without finishing. Ask it to continue or analyze again.' : '');
    const changed = read.length !== data.read.length;
    read = data.read;
    all.push(...data.steps);
    scrub.max = String(all.length);
    count.textContent = scrub.value + ' / ' + all.length;
    if (first || changed) draw(Number(scrub.value));
    if (follow && data.steps.length) {
      if (motion.matches || (first && !animateStart && data.status !== 'working')) draw(all.length);
      else if (!playing) play();
    }
    first = false;
  }
  return { receive, reveal };
}
