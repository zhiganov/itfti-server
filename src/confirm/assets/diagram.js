const source = document.getElementById('theory-diagram-source').content.textContent;
const box = document.getElementById('theory-diagram-box');
const status = document.getElementById('theory-diagram-status');
const unavailable = 'The diagram could not be drawn. You can review the theory in the text above.';

async function showDiagram() {
  status.textContent = 'Drawing the diagram…';
  const { default: mermaid } = await import('mermaid');
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    htmlLabels: false,
    fontFamily: 'system-ui, sans-serif',
    flowchart: { useMaxWidth: false },
  });

  const narrow = matchMedia('(max-width: 720px)');
  let latest = 0;
  async function draw() {
    const version = ++latest;
    const diagram = narrow.matches ? source.replace(/^flowchart LR/, 'flowchart TD') : source;
    // Mermaid needs a measurable SVG while it draws. Keep it out of view and out of the page flow.
    const measurement = document.createElement('div');
    measurement.className = 'diagram-measurement';
    measurement.setAttribute('aria-hidden', 'true');
    measurement.style.cssText = 'position: fixed; inset: 0; visibility: hidden; opacity: 0; overflow: hidden; pointer-events: none';
    document.body.append(measurement);
    try {
      const { svg } = await mermaid.render(`theory-diagram-${version}`, diagram, measurement);
      if (version !== latest) return;
      // Mermaid sanitizes this generated SVG in strict mode.
      box.innerHTML = svg;
      box.hidden = false;
      status.hidden = true;
    } catch {
      if (version !== latest) return;
      box.hidden = true;
      status.textContent = unavailable;
      status.hidden = false;
    } finally {
      measurement.remove();
    }
  }

  narrow.addEventListener('change', draw);
  await draw();
}

showDiagram().catch(() => { status.textContent = unavailable; });
