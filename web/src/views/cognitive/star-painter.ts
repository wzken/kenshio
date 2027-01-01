import * as React from 'react';
import type { NodeObject, LinkObject } from 'react-force-graph-2d';
import { clamp, KIND_META, endpointId, type StarNode, type StarLink } from './star-model';
import { scopedMediaUrl, type MemorySelection } from './use-memory-selection';

function baseRadiusOf(node: StarNode): number {
  const deg = Math.min(12, node.degree || 0);
  if (node.kind === 'entity') return 7 + deg * 0.35;
  if (node.kind === 'directive') return 5.2 + deg * 0.22;
  if (node.kind === 'claim') return 4.6 + deg * 0.22;
  return 3.2 + deg * 0.14;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function drawStarSpikes(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  armLen: number,
  thickness: number,
  glowRgb: string,
  intensity: number,
  withDiagonal: boolean,
): void {
  const drawAxis = (dx: number, dy: number, len: number, width: number, alpha: number) => {
    const grad = ctx.createLinearGradient(x - dx * len, y - dy * len, x + dx * len, y + dy * len);
    grad.addColorStop(0, `rgba(${glowRgb}, 0)`);
    grad.addColorStop(0.42, `rgba(${glowRgb}, ${(alpha * 0.65).toFixed(3)})`);
    grad.addColorStop(0.5, `rgba(255, 255, 255, ${Math.min(1, alpha * 1.15).toFixed(3)})`);
    grad.addColorStop(0.58, `rgba(${glowRgb}, ${(alpha * 0.65).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${glowRgb}, 0)`);
    ctx.strokeStyle = grad;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x - dx * len, y - dy * len);
    ctx.lineTo(x + dx * len, y + dy * len);
    ctx.stroke();
  };
  drawAxis(1, 0, armLen, thickness, intensity);
  drawAxis(0, 1, armLen, thickness, intensity);
  if (withDiagonal) {
    const diag = armLen * 0.56;
    const inv = Math.SQRT1_2;
    drawAxis(inv, inv, diag, thickness * 0.72, intensity * 0.58);
    drawAxis(inv, -inv, diag, thickness * 0.72, intensity * 0.58);
  }
}

function drawOrbitalRing(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  radius: number,
  glowRgb: string,
  alpha: number,
  lineWidth: number,
): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(-0.34);
  ctx.strokeStyle = `rgba(${glowRgb}, ${alpha.toFixed(3)})`;
  ctx.lineWidth = lineWidth;
  ctx.beginPath();
  ctx.ellipse(0, 0, radius * 1.85, radius * 0.64, 0, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

interface PaintState {
  selectedId?: string;
  hoveredId?: string;
  activeFocusId?: string;
  focusNeighbors: Set<string>;
  isDarkCanvas: boolean;
  isStarmap: boolean;
  imageCacheTick: number;
  imageCacheRef: MemorySelection['imageCacheRef'];
}

export function useStarPainter({ selectedId, hoveredId, activeFocusId, focusNeighbors, isDarkCanvas,
  isStarmap, imageCacheTick, imageCacheRef }: PaintState) {
  // 自定义节点绘制：实现缩放分层 LOD + 圆形裁剪微缩图 + 柔和星晕
  const paintNode = React.useCallback(
    (nodeObj: NodeObject, ctx: CanvasRenderingContext2D, globalScale: number) => {
      void imageCacheTick;
      const node = nodeObj as StarNode;
      if (typeof node.x !== 'number' || typeof node.y !== 'number') return;

      const x = node.x;
      const y = node.y;
      const isSelected = selectedId === node.id;
      const isHovered = hoveredId === node.id;
      const inFocus = !activeFocusId || focusNeighbors.has(node.id);
      const alpha = inFocus ? (node.isActive ? 1 : 0.45) : 0.16;

      const meta = KIND_META[node.kind];
      const baseColor = isDarkCanvas ? meta.starmapColor : meta.classicColor;
      const baseR = baseRadiusOf(node);
      const hasMedia = Boolean(node.mediaSha256);
      const cachedImg = node.mediaSha256 ? imageCacheRef.current.get(scopedMediaUrl(node.mediaSha256, node.scopeKey)) : undefined;
      const imgReady = Boolean(
        cachedImg?.status === 'ready' && cachedImg.img && cachedImg.img.complete && cachedImg.img.naturalWidth > 0,
      );

      // 图文节点拉近平滑浮现圆形微缩图
      const thumbMix = hasMedia
        ? isSelected
          ? 1
          : clamp((globalScale - 1.0) / 0.72, 0, 1)
        : 0;
      const radius = baseR + thumbMix * 8.5 + (isSelected ? 1.8 : isHovered ? 1 : 0);

      ctx.save();
      ctx.globalAlpha = alpha;

      const glowRgb = meta.starmapGlowRgb;
      const isHubStar = node.kind === 'entity' || node.degree >= 4;

      // 1) 深空多层恒星日冕光晕 + 枢纽星环 + 十字星芒（零 shadowBlur，纯渐变 60fps）
      if (isStarmap) {
        const haloScale = isSelected ? 4.4 : isHovered ? 3.8 : isHubStar ? 3.4 : node.kind === 'utterance' ? 2.1 : 2.7;
        const haloR = radius * haloScale;
        const outerAlpha = isSelected ? 0.42 : isHovered ? 0.34 : isHubStar ? 0.28 : node.kind === 'utterance' ? 0.14 : 0.21;
        const grad = ctx.createRadialGradient(x, y, radius * 0.18, x, y, haloR);
        grad.addColorStop(0, `rgba(255, 255, 255, ${(outerAlpha * 0.9).toFixed(3)})`);
        grad.addColorStop(0.28, `rgba(${glowRgb}, ${outerAlpha.toFixed(3)})`);
        grad.addColorStop(0.65, `rgba(${glowRgb}, ${(outerAlpha * 0.26).toFixed(3)})`);
        grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.arc(x, y, haloR, 0, Math.PI * 2);
        ctx.fill();

        if ((node.kind === 'entity' && node.degree >= 2) || isSelected) {
          drawOrbitalRing(
            ctx,
            x,
            y,
            radius,
            glowRgb,
            isSelected ? 0.55 : 0.3,
            (isSelected ? 1.15 : 0.8) / Math.max(0.75, globalScale * 0.6),
          );
        }

        if (isSelected || isHovered || node.kind === 'entity' || node.kind === 'directive' || node.degree >= 4) {
          const spikeLen = radius * (isSelected ? 3.9 : isHovered ? 3.2 : node.kind === 'entity' ? 2.9 : 2.3);
          const spikeWidth = (isSelected ? 1.35 : 0.95) / Math.max(0.7, globalScale * 0.55);
          drawStarSpikes(
            ctx,
            x,
            y,
            spikeLen,
            spikeWidth,
            glowRgb,
            isSelected ? 0.92 : isHovered ? 0.8 : 0.62,
            isSelected || node.kind === 'entity',
          );
        }
      }

      // 2) 星体核心 / 图文圆形微缩图
      if (thumbMix > 0.05 && imgReady && cachedImg?.img) {
        const img = cachedImg.img;
        const side = Math.min(img.naturalWidth, img.naturalHeight);
        const sx = (img.naturalWidth - side) / 2;
        const sy = (img.naturalHeight - side) / 2;

        // 底层圆盘兜底
        ctx.fillStyle = isDarkCanvas ? '#11172a' : '#e4e7ec';
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();

        // 圆形裁剪微缩图
        ctx.save();
        ctx.globalAlpha = alpha * thumbMix;
        ctx.beginPath();
        ctx.arc(x, y, Math.max(1, radius - 0.8), 0, Math.PI * 2);
        ctx.clip();
        ctx.drawImage(img, sx, sy, side, side, x - radius, y - radius, radius * 2, radius * 2);
        ctx.restore();

        // 星光发光边框环
        ctx.strokeStyle = isSelected
          ? '#7dd3fc'
          : isDarkCanvas
            ? `rgba(${glowRgb}, 0.88)`
            : 'rgba(37, 99, 235, 0.55)';
        ctx.lineWidth = (isSelected ? 2.2 : 1.35) / Math.max(0.8, globalScale * 0.6);
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.stroke();
      } else {
        // 星体球面立体渐变内核（深空模式呈星辰辉光，清爽模式保持利落实色）
        if (isStarmap) {
          const sphere = ctx.createRadialGradient(
            x - radius * 0.28,
            y - radius * 0.28,
            radius * 0.08,
            x,
            y,
            radius,
          );
          sphere.addColorStop(0, '#ffffff');
          sphere.addColorStop(0.38, baseColor);
          sphere.addColorStop(1, `rgba(${glowRgb}, 0.72)`);
          ctx.fillStyle = sphere;
        } else {
          ctx.fillStyle = baseColor;
        }
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();

        // 恒星与高亮节点的炽白核心
        if (isStarmap && (node.kind === 'entity' || node.kind === 'directive' || isSelected)) {
          ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
          ctx.beginPath();
          ctx.arc(x, y, radius * 0.34, 0, Math.PI * 2);
          ctx.fill();
        }

        // 远景下的图文记忆双圈提示环，提示放大可看图
        if (hasMedia) {
          ctx.strokeStyle = isDarkCanvas ? 'rgba(56, 189, 248, 0.82)' : 'rgba(37, 99, 235, 0.55)';
          ctx.lineWidth = 1.0 / Math.max(0.7, globalScale * 0.5);
          ctx.beginPath();
          ctx.arc(x, y, radius + 2.6, 0, Math.PI * 2);
          ctx.stroke();
        }

        if (isSelected || isHovered) {
          ctx.strokeStyle = isSelected
            ? isDarkCanvas ? '#7dd3fc' : '#2563eb'
            : isDarkCanvas ? `rgba(${glowRgb}, 0.85)` : 'rgba(15,23,42,0.5)';
          ctx.lineWidth = (isSelected ? 1.7 : 1.35) / Math.max(0.7, globalScale * 0.5);
          ctx.beginPath();
          ctx.arc(x, y, radius + 2.6, 0, Math.PI * 2);
          ctx.stroke();
          if (isSelected && isStarmap) {
            ctx.strokeStyle = `rgba(${glowRgb}, 0.35)`;
            ctx.lineWidth = 1.0 / Math.max(0.7, globalScale * 0.5);
            ctx.beginPath();
            ctx.arc(x, y, radius + 5.2, 0, Math.PI * 2);
            ctx.stroke();
          }
        }
      }

      // 3) 缩放分级文字标签（防拥挤）
      const shouldShowLabel =
        isSelected ||
        isHovered ||
        (activeFocusId && inFocus && globalScale >= 0.7) ||
        (node.kind === 'entity' && globalScale >= 0.45) ||
        (hasMedia && globalScale >= 1.05) ||
        (node.degree >= 2 && globalScale >= 1.15) ||
        (node.kind !== 'utterance' && globalScale >= 1.65) ||
        globalScale >= 2.35;

      if (shouldShowLabel) {
        const screenFontSize = isSelected || node.kind === 'entity' ? 11.5 : 10.5;
        const fontSize = screenFontSize / globalScale;
        const labelAlpha =
          isSelected || isHovered || node.kind === 'entity'
            ? alpha
            : alpha * clamp((globalScale - 0.85) / 0.65, 0.35, 0.92);

        ctx.globalAlpha = labelAlpha;
        ctx.font = `${isSelected || node.kind === 'entity' ? '600' : '500'} ${fontSize}px Inter, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';

        const labelText = node.label;
        const textWidth = ctx.measureText(labelText).width;
        const padX = 4.5 / globalScale;
        const padY = 2.2 / globalScale;
        const labelY = y + radius + 3.5 / globalScale;

        if (isSelected || isHovered || node.kind === 'entity' || thumbMix > 0.5) {
          ctx.fillStyle = isDarkCanvas ? 'rgba(10, 13, 20, 0.74)' : 'rgba(255, 255, 255, 0.86)';
          drawRoundedRect(
            ctx,
            x - textWidth / 2 - padX,
            labelY - padY * 0.5,
            textWidth + padX * 2,
            fontSize + padY * 1.6,
            4 / globalScale,
          );
          ctx.fill();
        }

        ctx.fillStyle = isSelected
          ? isDarkCanvas
            ? '#f8fafc'
            : '#0f172a'
          : isDarkCanvas
            ? '#cbd5e1'
            : '#334155';
        ctx.fillText(labelText, x, labelY);
      }

      ctx.restore();
    },
    [selectedId, hoveredId, activeFocusId, focusNeighbors, isDarkCanvas, isStarmap, imageCacheTick, imageCacheRef],
  );

  // 点击热区与绘制半径严格同步
  const paintPointerArea = React.useCallback(
    (nodeObj: NodeObject, color: string, ctx: CanvasRenderingContext2D, globalScale: number) => {
      const node = nodeObj as StarNode;
      if (typeof node.x !== 'number' || typeof node.y !== 'number') return;
      const baseR = baseRadiusOf(node);
      const thumbBoost = node.mediaSha256 ? clamp((globalScale - 1.0) / 0.72, 0, 1) * 8.5 : 0;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(node.x, node.y, baseR + thumbBoost + 4, 0, Math.PI * 2);
      ctx.fill();
    },
    [],
  );

  const isEdgeHighlighted = React.useCallback(
    (linkObj: LinkObject): boolean => {
      if (!activeFocusId) return false;
      const link = linkObj as StarLink;
      const s = endpointId(link.source);
      const t = endpointId(link.target);
      return s === activeFocusId || t === activeFocusId;
    },
    [activeFocusId],
  );

  const linkColor = React.useCallback(
    (linkObj: LinkObject): string => {
      const link = linkObj as StarLink;
      const highlighted = isEdgeHighlighted(link);
      const dimmed = Boolean(activeFocusId) && !highlighted;
      if (link.relation === 'SUPERSEDES') {
        if (dimmed) return isDarkCanvas ? 'rgba(251, 191, 36, 0.08)' : 'rgba(217, 119, 6, 0.1)';
        return highlighted
          ? isDarkCanvas ? 'rgba(251, 191, 36, 0.92)' : 'rgba(217, 119, 6, 0.85)'
          : isDarkCanvas ? 'rgba(251, 191, 36, 0.38)' : 'rgba(217, 119, 6, 0.38)';
      }
      if (link.relation === 'DERIVED_FROM') {
        if (dimmed) return isDarkCanvas ? 'rgba(167, 139, 250, 0.07)' : 'rgba(79, 70, 229, 0.08)';
        return highlighted
          ? isDarkCanvas ? 'rgba(196, 181, 253, 0.86)' : 'rgba(79, 70, 229, 0.75)'
          : isDarkCanvas ? 'rgba(167, 139, 250, 0.28)' : 'rgba(79, 70, 229, 0.24)';
      }
      if (dimmed) return isDarkCanvas ? 'rgba(148, 163, 184, 0.06)' : 'rgba(15, 23, 42, 0.06)';
      return highlighted
        ? isDarkCanvas ? 'rgba(56, 189, 248, 0.90)' : 'rgba(37, 99, 235, 0.75)'
        : isDarkCanvas ? 'rgba(129, 140, 248, 0.30)' : 'rgba(15, 23, 42, 0.16)';
    },
    [activeFocusId, isEdgeHighlighted, isDarkCanvas],
  );
  return { paintNode, paintPointerArea, isEdgeHighlighted, linkColor };
}
