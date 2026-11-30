const steps = [
  ['methodGenerate', 'methodGenerateDetail'],
  ['methodReview', 'methodReviewDetail'],
  ['methodSelect', 'methodSelectDetail'],
];

// Keep the selected phase when the workspace rebuilds the panel in another language.
let selected = 0;

// An illustrative factor surface. The grid, inspection slice and selected peak share one projection.
function surface(vector, eliteLabel) {
  const svg = vector('svg', {viewBox: '0 0 520 210', 'aria-hidden': 'true', focusable: 'false'});
  const project = (x, y, z = 0) => [262 + 169 * x + 69 * y, 154 - 10 * x + 33 * y - z];
  const hill = (x, y) =>
    107 * Math.exp(-(((x - 0.09 + y * 0.21) / 0.42) ** 2 + ((y + 0.18) / 0.76) ** 2)) +
    48 * Math.exp(-(((x + 0.62 + y * 0.12) / 0.32) ** 2 + ((y - 0.1) / 0.84) ** 2)) +
    37 * Math.exp(-(((x - 0.66) / 0.36) ** 2 + ((y - 0.38) / 0.55) ** 2));
  const point = ([x, y]) => x.toFixed(1) + ',' + y.toFixed(1);
  const line = points => 'M' + points.map(point).join('L');
  const path = (d, className) => vector('path', {d, class: className});
  const row = (y, flat = false) => Array.from({length: 49}, (_, i) => {
    const x = i / 24 - 1;
    return project(x, y, flat ? 0 : hill(x, y));
  });

  const floor = vector('g', {class: 'method-floor'});
  for (let n = -4; n <= 4; n++) {
    const at = n / 4;
    floor.append(path(line([project(at, -1.12), project(at, 1.12)]), ''),
      path(line([project(-1.12, at), project(1.12, at)]), ''));
  }
  svg.append(floor);

  // Draw back to front so the near side hides the grid behind the ridge.
  const foreground = vector('g', {class: 'method-foreground'});
  let back = row(-1);
  for (let i = 1; i <= 25; i++) {
    const y = i * 2 / 25 - 1, front = row(y);
    const face = line(back.concat(front.slice().reverse())) + 'Z';
    let ribs = '';
    for (let j = 0; j < front.length; j += 2) ribs += line([back[j], front[j]]);
    const layer = i <= 12 ? svg : foreground;
    layer.append(path(face, 'method-face'), path(ribs, 'method-ribs'), path(line(front), 'method-contour'));
    if (i === 12) {
      const baseline = row(y, true);
      svg.append(path(line(front.concat(baseline.reverse())) + 'Z', 'method-slice'),
        path(line(front), 'method-trace method-inspect'));
    }
    back = front;
  }
  svg.append(foreground);

  const summit = project(0.13, -0.18, hill(0.13, -0.18));
  const marks = vector('g', {class: 'method-summit'});
  const [x, y] = summit;
  const label = vector('text', {x: x + 48, y: y - 16});
  label.textContent = eliteLabel;
  marks.append(path(line([[x + 4, y - 4], [x + 17, y - 19], [x + 42, y - 19]]), 'method-leader'), label,
    vector('circle', {cx: x, cy: y, r: 7}),
    vector('circle', {cx: x, cy: y, r: 2.5, class: 'method-point'}));
  svg.append(marks);
  return svg;
}

export function methodStage(t, node, svg) {
  const stage = node('section', undefined, 'method-stage');
  const copy = node('div', undefined, 'method-copy');
  const title = node('h2', t('methodTitle'));
  title.id = 'methodTitle';
  stage.setAttribute('aria-labelledby', title.id);
  const description = node('p', undefined, 'method-description');
  description.setAttribute('aria-live', 'polite');
  copy.append(node('span', t('methodLabel'), 'method-kicker'), title, description);

  const controls = node('div', undefined, 'method-controls');
  controls.setAttribute('role', 'group');
  controls.setAttribute('aria-label', t('methodLabel'));
  const buttons = steps.map(([label], i) => {
    const button = node('button', t(label));
    button.type = 'button';
    button.onclick = () => select(i);
    return button;
  });
  function select(i) {
    selected = i;
    stage.dataset.phase = ['generate', 'review', 'select'][i];
    description.textContent = t(steps[i][1]);
    buttons.forEach((button, j) => button.setAttribute('aria-pressed', String(i === j)));
  }
  controls.append(...buttons);
  const picture = node('div', undefined, 'method-picture');
  picture.append(surface(svg, t('elite')));
  stage.append(copy, controls, picture);
  select(selected);
  return stage;
}
