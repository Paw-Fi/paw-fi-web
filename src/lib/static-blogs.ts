import type { Blog, BlogSummary } from "@/components/blogs/blogs.typing";

let staticBlogsPromise: Promise<Blog[]> | null = null;

export async function loadStaticBlogs(): Promise<Blog[]> {
  if (!staticBlogsPromise) {
    staticBlogsPromise = Promise.all([
      import("@/data/blogs/blogs"),
      import("@/data/blogs/cover-copies.generated"),
    ]).then(([{ blogs }, { coverCopies }]) =>
      blogs
        .map((blog) => ({
          ...blog,
          coverSrcSet: coverCopies[blog.coverImage],
        }))
        .sort(
          (a, b) =>
            new Date(b.publishedAt).getTime() -
            new Date(a.publishedAt).getTime(),
        ),
    );
  }

  return staticBlogsPromise;
}

export async function findStaticBlogBySlug(
  slug: string,
): Promise<Blog | undefined> {
  const blogs = await loadStaticBlogs();
  return blogs.find((blog) => blog.slug === slug);
}

/**
 * What a card shows of an article. Loader data is written into the page, so
 * the text of an article only belongs on the article's own page.
 */
export function summarizeBlog(blog: Blog): BlogSummary {
  const { content: _content, seo: _seo, ...summary } = blog;
  return summary;
}

/** The first three other articles that share a tag. */
export function findRelatedBlogs(
  blog: Blog,
  allBlogs: readonly Blog[],
): BlogSummary[] {
  const tagIds = blog.tags?.map((tag) => tag.id) || [];
  return allBlogs
    .filter(
      (candidate) =>
        candidate.id !== blog.id &&
        candidate.tags?.some((tag) => tagIds.includes(tag.id)),
    )
    .slice(0, 3)
    .map(summarizeBlog);
}
