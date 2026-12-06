import parse, { Element } from "html-react-parser";
import { Marked } from "marked";
import markedAlert from "marked-alert";
import dynamic from "next/dynamic";
import { v4 as uuid } from "uuid";

import MarkdownImage from "@/components/MarkdownImage";

const VideoPlayer = dynamic(() => import("@/components/VideoPlayer"), {
  ssr: false,
});

const marked = new Marked();
marked.use(markedAlert());

const createVideoPlayer = (src: string, id: string) => {
  const srcType = (src.split(".").pop() ?? "").toLowerCase();
  let videoType = "video/mp4";
  if (["mp4", "webm", "ogg"].includes(srcType)) {
    videoType = `video/${srcType}`;
  } else if (srcType === "m3u8") {
    videoType = "application/x-mpegURL";
  } else if (srcType === "mpd") {
    videoType = "application/dash+xml";
  }

  return (
    <VideoPlayer
      id={`video-${id}`}
      options={{
        sources: [{ src, type: videoType }],
        controls: true,
        crossOrigin: "anonymous",
      }}
      className="w-full"
    />
  );
};

const hasAnchorAncestor = (node: Element) => {
  let parent = node.parent;
  while (parent) {
    if (parent instanceof Element && parent.tagName === "a") {
      return true;
    }
    parent = parent.parent;
  }
  return false;
};

const parseMarkdownToReactNode = (markdown: string, id?: string) => {
  const _id = id ?? uuid();
  const html = marked.parse(markdown) as string;

  return parse(html, {
    replace: (domNode) => {
      if (!(domNode instanceof Element)) return undefined;
      const { tagName, attribs } = domNode;

      if (tagName === "img") {
        return (
          <MarkdownImage
            src={attribs.src}
            alt={attribs.alt}
            title={attribs.title}
            srcSet={attribs.srcset}
            sizes={attribs.sizes}
            htmlWidth={attribs.width}
            htmlHeight={attribs.height}
            galleryId={_id}
            insideLink={hasAnchorAncestor(domNode)}
          />
        );
      }

      if (tagName === "video" && attribs.src) {
        return createVideoPlayer(attribs.src, _id);
      }

      return undefined;
    },
  });
};

export default parseMarkdownToReactNode;
