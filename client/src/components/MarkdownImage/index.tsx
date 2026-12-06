"use client";

import { mdiArrowExpandVertical } from "@mdi/js";
import Icon from "@mdi/react";
import { type CSSProperties, useEffect, useRef, useState } from "react";

import { getSmallViewportHeight } from "@/utils/viewport";

const MAX_HEIGHT_RATIO = 0.6;
const MIN_WIDTH_PX = 240;
const MIN_WIDTH_RATIO = 0.6;
const LONG_IMAGE_EPSILON = 0.5;
const MAX_DIMENSION_CACHE_SIZE = 500;

type ParsedWidth = {
  unit: "px" | "percent";
  value: number;
};

type Dimensions = {
  width: number;
  height: number;
};

const imageDimensionCache = new Map<string, Dimensions>();

function cacheImageDimensions(src: string, dimensions: Dimensions) {
  if (
    !imageDimensionCache.has(src) &&
    imageDimensionCache.size >= MAX_DIMENSION_CACHE_SIZE
  ) {
    const oldestKey = imageDimensionCache.keys().next().value;
    if (oldestKey !== undefined) {
      imageDimensionCache.delete(oldestKey);
    }
  }
  imageDimensionCache.set(src, dimensions);
}

type MarkdownImageLayout = {
  mode: "auto" | "placeholder-height" | "sized" | "cropped";
  frameWidth?: string | number;
  frameHeight?: string | number;
  isLong: boolean;
};

export interface MarkdownImageProps {
  src?: string;
  alt?: string;
  title?: string;
  srcSet?: string;
  sizes?: string;
  htmlWidth?: string;
  htmlHeight?: string;
  galleryId?: string;
  insideLink?: boolean;
}

function parseWidthAttribute(raw?: string): ParsedWidth | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const match = /^(\d+(?:\.\d+)?)\s*(px|%)?$/i.exec(trimmed);
  if (!match) return undefined;

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;

  return {
    unit: match[2] === "%" ? "percent" : "px",
    value,
  };
}

function parseHeightAttribute(raw?: string): number | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const match = /^(\d+(?:\.\d+)?)\s*(?:px)?$/i.exec(trimmed);
  if (!match) return undefined;

  const value = Number(match[1]);
  if (!Number.isFinite(value) || value <= 0) return undefined;

  return value;
}

function resolveMarkdownImageLayout({
  isFailed,
  attrWidth,
  attrHeightPx,
  naturalSize,
  containerWidth,
  viewportHeight,
}: {
  isFailed: boolean;
  attrWidth?: ParsedWidth;
  attrHeightPx?: number;
  naturalSize?: Dimensions;
  containerWidth: number;
  viewportHeight: number;
}): MarkdownImageLayout {
  if (isFailed) {
    return { mode: "auto", isLong: false };
  }

  if (!naturalSize && attrHeightPx !== undefined && attrWidth === undefined) {
    const frameHeight =
      viewportHeight > 0
        ? Math.min(attrHeightPx, viewportHeight * MAX_HEIGHT_RATIO)
        : `min(${attrHeightPx}px, 60svh)`;

    return {
      mode: "placeholder-height",
      frameWidth: "100%",
      frameHeight,
      isLong: false,
    };
  }

  const sourceSize =
    naturalSize ??
    (attrWidth?.unit === "px" && attrHeightPx !== undefined
      ? { width: attrWidth.value, height: attrHeightPx }
      : undefined);

  if (!sourceSize || containerWidth <= 0 || viewportHeight <= 0) {
    return { mode: "auto", isLong: false };
  }

  const globalMaxH = viewportHeight * MAX_HEIGHT_RATIO;
  const explicitW = attrWidth
    ? attrWidth.unit === "px"
      ? attrWidth.value
      : (containerWidth * attrWidth.value) / 100
    : undefined;
  const explicitH = attrHeightPx;

  const maxW = Math.min(
    containerWidth,
    sourceSize.width,
    explicitW ?? Infinity,
  );
  const effMinW = Math.min(
    MIN_WIDTH_PX,
    containerWidth * MIN_WIDTH_RATIO,
    maxW,
  );
  const heightAtMinW = effMinW * (sourceSize.height / sourceSize.width);
  const isLong = heightAtMinW > globalMaxH + LONG_IMAGE_EPSILON;

  if (isLong) {
    return {
      mode: "cropped",
      frameWidth: effMinW,
      frameHeight: Math.min(globalMaxH, explicitH ?? Infinity),
      isLong: true,
    };
  }

  const maxH = Math.min(globalMaxH, explicitH ?? Infinity);
  const scale = Math.min(1, maxW / sourceSize.width, maxH / sourceSize.height);

  return {
    mode: "sized",
    frameWidth: sourceSize.width * scale,
    frameHeight: sourceSize.height * scale,
    isLong: false,
  };
}

export default function MarkdownImage({
  src,
  alt,
  title,
  srcSet,
  sizes,
  htmlWidth,
  htmlHeight,
  galleryId,
  insideLink = false,
}: MarkdownImageProps) {
  const slotRef = useRef<HTMLSpanElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  const [metrics, setMetrics] = useState({
    containerWidth: 0,
    viewportHeight: 0,
  });
  const [loadedMedia, setLoadedMedia] = useState<
    (Dimensions & { src: string }) | undefined
  >(undefined);
  const [loadedWithoutSizeSrc, setLoadedWithoutSizeSrc] = useState<
    string | undefined
  >(undefined);
  const [failedSrc, setFailedSrc] = useState<string | undefined>(undefined);

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot) return;

    const measure = () => {
      const containerWidth = slot.getBoundingClientRect().width;
      const viewportHeight = getSmallViewportHeight();
      setMetrics((prev) =>
        prev.containerWidth === containerWidth &&
        prev.viewportHeight === viewportHeight
          ? prev
          : { containerWidth, viewportHeight },
      );

      const img = imgRef.current;
      if (src && img && img.naturalWidth > 0 && img.naturalHeight > 0) {
        const nextSize = {
          width: img.naturalWidth,
          height: img.naturalHeight,
        };
        cacheImageDimensions(src, nextSize);
        setLoadedMedia((prev) =>
          prev?.src === src &&
          prev.width === nextSize.width &&
          prev.height === nextSize.height
            ? prev
            : { src, ...nextSize },
        );
      }
    };

    const observer = new ResizeObserver(measure);
    observer.observe(slot);
    window.addEventListener("resize", measure);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [src]);

  const attrWidth = parseWidthAttribute(htmlWidth);
  const attrHeightPx = parseHeightAttribute(htmlHeight);
  const isFailed = Boolean(src && failedSrc === src);
  const cachedDimensions =
    !isFailed && src ? imageDimensionCache.get(src) : undefined;
  const naturalSize =
    !isFailed && src
      ? loadedMedia?.src === src
        ? { width: loadedMedia.width, height: loadedMedia.height }
        : cachedDimensions
      : undefined;
  const hasNaturalSize = naturalSize !== undefined;

  useEffect(() => {
    const slot = slotRef.current;
    if (!slot || !src || hasNaturalSize || isFailed) return;

    let rafId = 0;

    const stopPolling = () => {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const pollDimensions = () => {
      rafId = 0;
      const img = imgRef.current;
      if (!img) return;

      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        const nextSize = {
          width: img.naturalWidth,
          height: img.naturalHeight,
        };
        cacheImageDimensions(src, nextSize);
        setLoadedMedia((prev) =>
          prev?.src === src &&
          prev.width === nextSize.width &&
          prev.height === nextSize.height
            ? prev
            : { src, ...nextSize },
        );
        return;
      }

      if (!img.complete) {
        rafId = requestAnimationFrame(pollDimensions);
      }
    };

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          if (!rafId) {
            rafId = requestAnimationFrame(pollDimensions);
          }
        } else {
          stopPolling();
        }
      },
      { rootMargin: "2500px 0px" },
    );

    observer.observe(slot);
    return () => {
      stopPolling();
      observer.disconnect();
    };
  }, [src, hasNaturalSize, isFailed]);

  const layout = resolveMarkdownImageLayout({
    isFailed,
    attrWidth,
    attrHeightPx,
    naturalSize,
    containerWidth: metrics.containerWidth,
    viewportHeight: metrics.viewportHeight,
  });

  const isFancyboxLink = Boolean(src && !insideLink);
  const loadedWithoutSize = Boolean(src && loadedWithoutSizeSrc === src);
  const hideImageUntilSized =
    Boolean(src) &&
    !isFailed &&
    !loadedWithoutSize &&
    (layout.mode === "placeholder-height" || layout.mode === "auto");

  const frameClassName = [
    "relative mx-auto block max-w-full overflow-hidden rounded-sm",
    layout.mode === "auto" ? "w-fit" : "",
    layout.mode === "placeholder-height" ? "bg-background-lighter" : "",
    isFancyboxLink ? "cursor-zoom-in no-underline hover:no-underline" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const frameStyle: CSSProperties | undefined =
    layout.mode === "auto"
      ? undefined
      : {
          width: layout.frameWidth,
          height: layout.frameHeight,
        };

  let imgClassName = "block size-full max-h-none object-contain";
  if (layout.mode === "cropped") {
    imgClassName = "block size-full max-h-none object-cover object-top";
  } else if (layout.mode === "auto") {
    imgClassName = "block h-auto max-h-[60svh] w-auto max-w-full rounded-sm";
  }
  if (hideImageUntilSized) {
    imgClassName = `${imgClassName} opacity-0`;
  }

  const imgStyle: CSSProperties | undefined =
    layout.mode === "auto" && !isFailed && attrWidth
      ? {
          maxWidth:
            attrWidth.unit === "px"
              ? `min(${attrWidth.value}px, 100%)`
              : `${attrWidth.value}%`,
        }
      : undefined;

  const imageNode = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      src={src}
      alt={alt ?? ""}
      title={title}
      srcSet={srcSet}
      sizes={sizes}
      loading="lazy"
      className={imgClassName}
      style={imgStyle}
      onLoad={(event) => {
        if (!src) return;
        const { naturalWidth, naturalHeight } = event.currentTarget;
        setFailedSrc((prev) => (prev === src ? undefined : prev));
        if (naturalWidth <= 0 || naturalHeight <= 0) {
          setLoadedWithoutSizeSrc(src);
          return;
        }
        const nextSize = { width: naturalWidth, height: naturalHeight };
        cacheImageDimensions(src, nextSize);
        setLoadedWithoutSizeSrc((prev) => (prev === src ? undefined : prev));
        setLoadedMedia((prev) =>
          prev?.src === src &&
          prev.width === nextSize.width &&
          prev.height === nextSize.height
            ? prev
            : { src, ...nextSize },
        );
      }}
      onError={() => {
        if (!src) return;
        imageDimensionCache.delete(src);
        setFailedSrc(src);
      }}
    />
  );

  const badgeNode = layout.isLong ? (
    <span
      aria-hidden="true"
      title="长图"
      className="absolute right-2 bottom-2 flex size-7 items-center justify-center rounded-full bg-black/65 text-white backdrop-blur-xs"
    >
      <Icon
        path={mdiArrowExpandVertical}
        className="size-4"
        aria-hidden="true"
      />
    </span>
  ) : null;

  return (
    <span ref={slotRef} className="block w-full">
      {isFancyboxLink ? (
        <a
          href={src}
          data-fancybox={galleryId ? `gallery-${galleryId}` : undefined}
          data-caption={alt}
          className={frameClassName}
          style={frameStyle}
        >
          {imageNode}
          {badgeNode}
        </a>
      ) : (
        <span className={frameClassName} style={frameStyle}>
          {imageNode}
          {badgeNode}
        </span>
      )}
    </span>
  );
}
