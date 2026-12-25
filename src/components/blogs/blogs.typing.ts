// src/data/blogs.ts
export interface BlogAuthor {
    id: string;
    name: string;
    avatar: string;
    /** A small copy for the page; `avatar` stays what search engines get. */
    avatarSmall?: string;
    title: string;
    bio: string;
  }
  
  export interface BlogTag {
    id: string;
    name: string;
    slug: string;
  }
  
  export interface Blog {
    id: string;
    slug: string;
    title: string;
    excerpt: string;
    content: string; // Markdown content
    coverImage: string;
    /** Smaller copies of the cover, made by scripts/make-picture-copies.mjs. */
    coverSrcSet?: string;
    hideCreditLabel?:boolean;
    author: BlogAuthor;
    tags: BlogTag[];
    publishedAt: string; // ISO date string
    readTime: number; // in minutes
    featured: boolean;
    seo: {
      metaTitle?: string;
      metaDescription?: string;
      keywords?: string;
    };
  }

/** An article without its text, for lists and cards. */
export type BlogSummary = Omit<Blog, "content" | "seo">;
