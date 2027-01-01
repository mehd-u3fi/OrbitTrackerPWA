// Canvas charts shared by the detail, Doppler and pointing screens.

import { Fmt } from './format.js';

const ACCENT = '#6bdec9';
const WARM = '#fabf6b';
const STROKE = 'rgba(255,255,255,0.07)';
const MUTED = 'rgba(232,236,245,0.56)';

function prepare(canvas, cssWidth, cssHeight) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const width = Math.max(1, Math.floor(cssWidth * dpr));
  const height = Math.max(1, Math.floor(cssHeight * dpr));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cssWidth, cssHeight);
  return { ctx, width: cssWidth, height: cssHeight };
}

export function drawPolarPlot(canvas, samples, current) {
  const cssWidth = canvas.clientWidth || 280;
  const cssHeight = cssWidth;
  canvas.style.height = `${cssHeight}px`;
  const { ctx, width, height } = prepare(canvas, cssWidth, cssHeight);
  const center = { x: width / 2, y: height / 2 };
  const radius = Math.max(24, Math.min(width, height) / 2 - 20);

  ctx.lineWidth = 1;
  for (const elevation of [30, 60]) {
    const ringRadius = radius * (1 - elevation / 90);
    ctx.beginPath();
    ctx.arc(center.x, center.y, ringRadius, 0, Math.PI * 2);
    ctx.strokeStyle = STROKE;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.arc(center.x, center.y, radius, 0, Math.PI * 2);
  ctx.strokeStyle = 'rgba(232,236,245,0.18)';
  ctx.stroke();

  ctx.beginPath();
  ctx.moveTo(center.x - radius, center.y);
  ctx.lineTo(center.x + radius, center.y);
  ctx.moveTo(center.x, center.y - radius);
  ctx.lineTo(center.x, center.y + radius);
  ctx.strokeStyle = STROKE;
  ctx.stroke();

  ctx.fillStyle = MUTED;
  ctx.font = '600 11px -apple-system, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (const [label, x, y] of [['N', center.x, center.y - radius - 11], ['S', center.x, center.y + radius + 11], ['E', center.x + radius + 11, center.y], ['W', center.x - radius - 11, center.y]]) {
    ctx.fillText(label, x, y);
  }

  const point = (azimuth, elevation) => {
    const clamped = Math.min(90, Math.max(0, elevation));
    const rho = radius * (1 - clamped / 90);
    const angle = azimuth * Math.PI / 180;
    return { x: center.x + rho * Math.sin(angle), y: center.y - rho * Math.cos(angle) };
  };

  if (samples && samples.length > 1) {
    ctx.beginPath();
    samples.forEach((sample, index) => {
      const p = point(sample.azimuth, sample.elevation);
      if (index === 0) ctx.moveTo(p.x, p.y);
      else ctx.lineTo(p.x, p.y);
    });
    ctx.strokeStyle = 'rgba(107,222,201,0.85)';
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  ctx.beginPath();
  ctx.arc(center.x, center.y, 1.6, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(232,236,245,0.5)';
  ctx.fill();

  if (current) {
    const p = point(current.azimuth, current.elevation);
    ctx.beginPath();
    ctx.arc(p.x, p.y, 8, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(107,222,201,0.45)';
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
    ctx.fillStyle = ACCENT;
    ctx.fill();
  }
}

export function drawElevationChart(canvas, pass) {
  const cssWidth = canvas.clientWidth || 320;
  const cssHeight = 190;
  canvas.style.height = `${cssHeight}px`;
  const { ctx, width, height } = prepare(canvas, cssWidth, cssHeight);
  const left = 38;
  const right = 10;
  const top = 10;
  const bottom = 24;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;
  const maxY = Math.max(10, pass.maxElevation + 4);

  ctx.font = '10px -apple-system, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (let i = 0; i <= 3; i += 1) {
    const y = top + plotHeight * (1 - i / 3);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(width - right, y);
    ctx.strokeStyle = STROKE;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = MUTED;
    ctx.textAlign = 'right';
    ctx.fillText(Fmt.wholeDegrees(maxY * i / 3), left - 6, y);
  }

  const span = pass.los - pass.aos || 1;
  const xFor = (time) => left + ((time - pass.aos) / span) * plotWidth;
  const yFor = (elevation) => top + plotHeight * (1 - Math.max(0, elevation) / maxY);

  ctx.textAlign = 'center';
  for (let i = 0; i <= 3; i += 1) {
    const time = pass.aos + span * i / 3;
    const x = xFor(time);
    ctx.fillStyle = MUTED;
    ctx.fillText(Fmt.shortTime(time), x, height - 10);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + plotHeight);
    ctx.strokeStyle = STROKE;
    ctx.stroke();
  }

  if (pass.samples.length > 1) {
    const gradient = ctx.createLinearGradient(0, top, 0, top + plotHeight);
    gradient.addColorStop(0, 'rgba(107,222,201,0.28)');
    gradient.addColorStop(1, 'rgba(107,222,201,0.02)');
    ctx.beginPath();
    pass.samples.forEach((sample, index) => {
      const x = xFor(sample.time);
      const y = yFor(sample.elevation);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(xFor(pass.samples[pass.samples.length - 1].time), top + plotHeight);
    ctx.lineTo(xFor(pass.samples[0].time), top + plotHeight);
    ctx.closePath();
    ctx.fillStyle = gradient;
    ctx.fill();

    ctx.beginPath();
    pass.samples.forEach((sample, index) => {
      const x = xFor(sample.time);
      const y = yFor(sample.elevation);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  const cx = xFor(pass.culmination);
  ctx.beginPath();
  ctx.setLineDash([4, 3]);
  ctx.moveTo(cx, top);
  ctx.lineTo(cx, top + plotHeight);
  ctx.strokeStyle = 'rgba(250,191,107,0.7)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.setLineDash([]);
}

export function drawDopplerChart(canvas, profile, pass, live, liveRate, baseDownlink, downlinkShift) {
  const cssWidth = canvas.clientWidth || 320;
  const cssHeight = 200;
  canvas.style.height = `${cssHeight}px`;
  const { ctx, width, height } = prepare(canvas, cssWidth, cssHeight);
  const left = 44;
  const right = 10;
  const top = 12;
  const bottom = 24;
  const plotWidth = width - left - right;
  const plotHeight = height - top - bottom;

  const values = profile.map((sample) => downlinkShift(baseDownlink, sample.rangeRate) / 1000);
  const maxAbs = Math.max(1, ...values.map((v) => Math.abs(v))) * 1.1;
  const span = (pass.los - pass.aos) || 1;
  const xFor = (time) => left + ((time - pass.aos) / span) * plotWidth;
  const yFor = (khz) => top + plotHeight * (0.5 - khz / (2 * maxAbs));

  ctx.font = '10px -apple-system, system-ui, sans-serif';
  ctx.textBaseline = 'middle';
  for (let i = -1; i <= 1; i += 1) {
    const y = yFor(maxAbs * i * 0.8);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(width - right, y);
    ctx.strokeStyle = i === 0 ? 'rgba(255,255,255,0.14)' : STROKE;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = MUTED;
    ctx.textAlign = 'right';
    ctx.fillText(`${i > 0 ? '+' : ''}${(maxAbs * i * 0.8).toFixed(1)}`, left - 6, y);
  }

  ctx.textAlign = 'center';
  for (let i = 0; i <= 3; i += 1) {
    const time = pass.aos + span * i / 3;
    ctx.fillStyle = MUTED;
    ctx.fillText(Fmt.shortTime(time), xFor(time), height - 10);
  }

  ctx.beginPath();
  ctx.setLineDash([3, 3]);
  ctx.moveTo(xFor(pass.aos), top);
  ctx.lineTo(xFor(pass.aos), top + plotHeight);
  ctx.moveTo(xFor(pass.los), top);
  ctx.lineTo(xFor(pass.los), top + plotHeight);
  ctx.strokeStyle = 'rgba(232,236,245,0.3)';
  ctx.stroke();
  ctx.setLineDash([]);

  if (profile.length > 1) {
    ctx.beginPath();
    profile.forEach((sample, index) => {
      const x = xFor(sample.time);
      const y = yFor(downlinkShift(baseDownlink, sample.rangeRate) / 1000);
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = ACCENT;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    ctx.stroke();
  }

  if (pass.contains(live) && liveRate !== null) {
    const x = xFor(live);
    const y = yFor(downlinkShift(baseDownlink, liveRate) / 1000);
    ctx.beginPath();
    ctx.moveTo(x, top);
    ctx.lineTo(x, top + plotHeight);
    ctx.strokeStyle = 'rgba(250,191,107,0.8)';
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fillStyle = WARM;
    ctx.fill();
  }
}
