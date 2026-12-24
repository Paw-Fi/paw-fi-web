/**
 * Hardcoded App Store Reviews for Moneko
 *
 * To update these reviews:
 * 1. Copy new reviews from App Store Connect
 * 2. Add them to the reviews array below
 * 3. Update the RATING constant if needed
 *
 * Format:
 * {
 *   id: string (unique identifier),
 *   rating: 1-5,
 *   title: string (review title),
 *   body: string (review content),
 *   reviewerNickname: string (reviewer name),
 *   createdDate: string (ISO date),
 *   territory: string (country code, e.g., "USA", "GBR", "CAN")
 * }
 */

export interface Review {
  id: string;
  rating: number;
  title: string;
  body: string;
  reviewerNickname: string;
  createdDate: string;
  territory: string;
}

// App Store rating to display in header
export const APP_STORE_RATING = 4.8;

// Store review counts used in public marketing copy
export const APP_STORE_REVIEW_COUNT = 92;
export const PLAY_STORE_REVIEW_COUNT = 24;

// Hardcoded 5-star reviews - REAL REVIEWS FROM APP STORE
export const appStoreReviews: Review[] = [
  {
    id: "review-001",
    rating: 5,
    title: "t:reviews.review-001.title",
    body: "t:reviews.review-001.body",
    reviewerNickname: "Sameulchee",
    createdDate: "2026-02-08T10:30:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-002",
    rating: 5,
    title: "t:reviews.review-002.title",
    body: "t:reviews.review-002.body",
    reviewerNickname: "Sarah SNi",
    createdDate: "2026-02-04T14:22:00-08:00",
    territory: "CAN",
  },
  {
    id: "review-003",
    rating: 5,
    title: "t:reviews.review-003.title",
    body: "t:reviews.review-003.body",
    reviewerNickname: "Dato Wafiy Aziz",
    createdDate: "2026-02-04T09:15:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-004",
    rating: 5,
    title: "t:reviews.review-004.title",
    body: "t:reviews.review-004.body",
    reviewerNickname: "MilMayr",
    createdDate: "2026-02-03T16:45:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-005",
    rating: 5,
    title: "t:reviews.review-005.title",
    body: "t:reviews.review-005.body",
    reviewerNickname: "AcE",
    createdDate: "2026-02-02T11:20:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-006",
    rating: 5,
    title: "t:reviews.review-006.title",
    body: "t:reviews.review-006.body",
    reviewerNickname: "Usnsbsb",
    createdDate: "2026-02-02T13:10:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-007",
    rating: 5,
    title: "t:reviews.review-007.title",
    body: "t:reviews.review-007.body",
    reviewerNickname: "utsavdotpro",
    createdDate: "2026-01-31T15:30:00-08:00",
    territory: "IND",
  },
  {
    id: "review-008",
    rating: 5,
    title: "t:reviews.review-008.title",
    body: "t:reviews.review-008.body",
    reviewerNickname: "Ankitkumar Singh",
    createdDate: "2026-02-09T04:01:00-08:00",
    territory: "IND",
  },
  {
    id: "review-009",
    rating: 5,
    title: "t:reviews.review-009.title",
    body: "t:reviews.review-009.body",
    reviewerNickname: "Chris Mayberry",
    createdDate: "2026-02-06T03:23:00-08:00",
    territory: "USA",
  },
  {
    id: "review-010",
    rating: 5,
    title: "t:reviews.review-010.title",
    body: "t:reviews.review-010.body",
    reviewerNickname: "ram prasad",
    createdDate: "2026-02-03T03:31:00-08:00",
    territory: "IND",
  },
  {
    id: "review-011",
    rating: 5,
    title: "t:reviews.review-011.title",
    body: "t:reviews.review-011.body",
    reviewerNickname: "Giotto",
    createdDate: "2026-02-02T01:36:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-012",
    rating: 5,
    title: "t:reviews.review-012.title",
    body: "t:reviews.review-012.body",
    reviewerNickname: "conekt conekt",
    createdDate: "2026-01-30T12:14:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-013",
    rating: 5,
    title: "t:reviews.review-013.title",
    body: "t:reviews.review-013.body",
    reviewerNickname: "Dr. Rahul Mishra",
    createdDate: "2026-01-29T21:05:00-08:00",
    territory: "IND",
  },
  {
    id: "review-014",
    rating: 5,
    title: "t:reviews.review-014.title",
    body: "t:reviews.review-014.body",
    reviewerNickname: "Datura mon amour",
    createdDate: "2026-02-07T10:30:00-08:00",
    territory: "FRA",
  },
  {
    id: "review-015",
    rating: 5,
    title: "t:reviews.review-015.title",
    body: "t:reviews.review-015.body",
    reviewerNickname: "Duongdev",
    createdDate: "2026-02-07T14:22:00-08:00",
    territory: "VNM",
  },
  {
    id: "review-016",
    rating: 5,
    title: "t:reviews.review-016.title",
    body: "t:reviews.review-016.body",
    reviewerNickname: "WardAlakhras",
    createdDate: "2026-02-04T09:15:00-08:00",
    territory: "USA",
  },
  {
    id: "review-017",
    rating: 5,
    title: "t:reviews.review-017.title",
    body: "t:reviews.review-017.body",
    reviewerNickname: "dqbao09",
    createdDate: "2026-02-03T16:45:00-08:00",
    territory: "VNM",
  },
  {
    id: "review-018",
    rating: 5,
    title: "t:reviews.review-018.title",
    body: "t:reviews.review-018.body",
    reviewerNickname: "DeeNewyork",
    createdDate: "2026-03-26T16:45:00-08:00",
    territory: "IND",
  },
  {
    id: "review-019",
    rating: 5,
    title: "t:reviews.review-019.title",
    body: "t:reviews.review-019.body",
    reviewerNickname: "Maple382",
    createdDate: "2026-03-14T16:45:00-08:00",
    territory: "USA",
  },
  {
    id: "review-020",
    rating: 5,
    title: "t:reviews.review-020.title",
    body: "t:reviews.review-020.body",
    reviewerNickname: "JPTohhhh",
    createdDate: "2026-04-07T16:45:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-021",
    rating: 5,
    title: "t:reviews.review-021.title",
    body: "t:reviews.review-021.body",
    reviewerNickname: "iamnoman21",
    createdDate: "2026-04-17T12:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-022",
    rating: 5,
    title: "t:reviews.review-022.title",
    body: "t:reviews.review-022.body",
    reviewerNickname: "Tiaowu Lo",
    createdDate: "2026-04-17T12:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-023",
    rating: 5,
    title: "t:reviews.review-023.title",
    body: "t:reviews.review-023.body",
    reviewerNickname: "Kachiri Flores",
    createdDate: "2026-04-17T12:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-024",
    rating: 5,
    title: "t:reviews.review-024.title",
    body: "t:reviews.review-024.body",
    reviewerNickname: "Alansisa",
    createdDate: "2026-04-20T12:00:00+08:00",
    territory: "MYS",
  },
  {
    id: "review-025",
    rating: 5,
    title: "t:reviews.review-025.title",
    body: "t:reviews.review-025.body",
    reviewerNickname: "2.5Turbo",
    createdDate: "2026-04-20T12:00:00+08:00",
    territory: "MYS",
  },
  {
    id: "review-026",
    rating: 5,
    title: "t:reviews.review-026.title",
    body: "t:reviews.review-026.body",
    reviewerNickname: "elluelelf",
    createdDate: "2026-07-13T00:00:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-027",
    rating: 5,
    title: "t:reviews.review-027.title",
    body: "t:reviews.review-027.body",
    reviewerNickname: "WH904",
    createdDate: "2026-07-11T00:00:00-08:00",
    territory: "IRL",
  },
  {
    id: "review-028",
    rating: 5,
    title: "t:reviews.review-028.title",
    body: "t:reviews.review-028.body",
    reviewerNickname: "Ying Charlotte",
    createdDate: "2026-07-10T00:00:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-029",
    rating: 5,
    title: "t:reviews.review-029.title",
    body: "t:reviews.review-029.body",
    reviewerNickname: "Moimeme560",
    createdDate: "2026-07-13T00:00:00-08:00",
    territory: "CAN",
  },
  {
    id: "review-030",
    rating: 5,
    title: "t:reviews.review-030.title",
    body: "t:reviews.review-030.body",
    reviewerNickname: "maximaomega",
    createdDate: "2026-07-11T00:00:00-08:00",
    territory: "NLD",
  },
  {
    id: "review-031",
    rating: 5,
    title: "t:reviews.review-031.title",
    body: "t:reviews.review-031.body",
    reviewerNickname: "Not an Average Reader",
    createdDate: "2026-07-02T00:00:00-08:00",
    territory: "POL",
  },
  {
    id: "review-032",
    rating: 5,
    title: "t:reviews.review-032.title",
    body: "t:reviews.review-032.body",
    reviewerNickname: "Ntch32",
    createdDate: "2026-06-03T00:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-033",
    rating: 5,
    title: "t:reviews.review-033.title",
    body: "t:reviews.review-033.body",
    reviewerNickname: "hthonh",
    createdDate: "2026-06-25T00:00:00-08:00",
    territory: "VNM",
  },
  {
    id: "review-034",
    rating: 5,
    title: "t:reviews.review-034.title",
    body: "t:reviews.review-034.body",
    reviewerNickname: "jessj.930",
    createdDate: "2026-05-25T00:00:00-08:00",
    territory: "MYS",
  },
  {
    id: "review-035",
    rating: 5,
    title: "t:reviews.review-035.title",
    body: "t:reviews.review-035.body",
    reviewerNickname: "User34862",
    createdDate: "2026-02-19T00:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-036",
    rating: 5,
    title: "t:reviews.review-036.title",
    body: "t:reviews.review-036.body",
    reviewerNickname: "Tanay Arya",
    createdDate: "2026-02-02T00:00:00-08:00",
    territory: "IND",
  },
  {
    id: "review-037",
    rating: 5,
    title: "t:reviews.review-037.title",
    body: "t:reviews.review-037.body",
    reviewerNickname: "YoungNikolas",
    createdDate: "2026-01-31T00:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-038",
    rating: 5,
    title: "t:reviews.review-038.title",
    body: "t:reviews.review-038.body",
    reviewerNickname: "thomas Budiman",
    createdDate: "2026-07-14T00:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-039",
    rating: 5,
    title: "t:reviews.review-039.title",
    body: "t:reviews.review-039.body",
    reviewerNickname: "r",
    createdDate: "2026-07-13T00:00:00-08:00",
    territory: "USA",
  },
  {
    id: "review-040",
    rating: 5,
    title: "t:reviews.review-040.title",
    body: "t:reviews.review-040.body",
    reviewerNickname: "Mohsen Rezania",
    createdDate: "2026-07-11T00:00:00-08:00",
    territory: "USA",
  },
];

// Total review count for display (update this as you get more reviews)
export const TOTAL_REVIEW_COUNT =
  APP_STORE_REVIEW_COUNT + PLAY_STORE_REVIEW_COUNT;

// Helper to get all 5-star reviews (already filtered in the array above)
export const getFiveStarReviews = (): Review[] => {
  return appStoreReviews.filter((review) => review.rating === 5);
};

// Helper to shuffle reviews for variety
export const getShuffledReviews = (): Review[] => {
  const shuffled = [...appStoreReviews];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
};
