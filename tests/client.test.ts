import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CanvasClient } from "../src/client.js";

const BASE = "https://canvas.example.ac.uk";
type Handler = (url: URL, request: Request, call: number) => Response;

let requests: Array<{ url: URL; method: string; userAgent: string | null }>;

function mockCanvas(handler: Handler) {
  requests = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push({ url, method: request.method, userAgent: request.headers.get("user-agent") });
    return handler(url, request, requests.length);
  }));
}

const notFound = () => Response.json({ errors: [{ message: "not found" }] }, { status: 404 });
const forbidden = () => Response.json({ errors: [{ message: "user not authorised to perform that action" }] }, { status: 403 });
const routes = (map: Record<string, unknown>): Handler => (url) => {
  const body = map[url.pathname.replace("/api/v1", "")];
  if (body === undefined) return notFound();
  return body instanceof Response ? body.clone() : Response.json(body);
};
const newClient = () => new CanvasClient("token", "canvas.example.ac.uk", { adapter: "fetch", retryDelay: 1, maxRetries: 2 });

beforeEach(() => { vi.spyOn(console, "error").mockImplementation(() => {}); });
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("requests", () => {
  it("fetches each page once and returns no duplicates", async () => {
    mockCanvas((url) => {
      const page = Number(url.searchParams.get("page") ?? "1");
      const link = page < 4 ? { link: `<${BASE}/api/v1/courses?page=${page + 1}&per_page=100>; rel="next"` } : undefined;
      return Response.json([{ id: page * 10 }, { id: page * 10 + 1 }], { headers: link });
    });
    const courses = await newClient().listCourses();
    expect(courses.map((course) => course.id)).toEqual([10, 11, 20, 21, 30, 31, 40, 41]);
    expect(requests).toHaveLength(4);
    expect(requests[0].url.searchParams.get("per_page")).toBe("100");
    expect(requests[1].url.searchParams.getAll("per_page")).toEqual(["100"]);
  });

  it("keeps a per_page that the caller sets", async () => {
    mockCanvas(() => Response.json([]));
    await newClient().rawRequest("GET", "courses", { per_page: 3 });
    await newClient().rawRequest("GET", "courses?per_page=4");
    expect(requests.map((request) => request.url.searchParams.getAll("per_page"))).toEqual([["3"], ["4"]]);
  });

  it("sends a User-Agent", async () => {
    mockCanvas(() => Response.json([]));
    await newClient().listCalendarEvents();
    expect(requests[0].userAgent).toMatch(/^canvas-mcp-server/);
  });

  it("retries a failed read, but not a failed write", async () => {
    mockCanvas((_url, _request, call) => call < 3 ? Response.json({}, { status: 500 }) : Response.json({ id: 1 }));
    await expect(newClient().getUserProfile()).resolves.toEqual({ id: 1 });
    expect(requests).toHaveLength(3);

    mockCanvas(() => Response.json({}, { status: 500 }));
    await expect(newClient().postToDiscussion(1, 2, "hi")).rejects.toThrow("500");
    expect(requests).toHaveLength(1);
  });

  it("reads Retry-After as seconds", async () => {
    vi.useFakeTimers();
    try {
      mockCanvas((_url, _request, call) => call === 1
        ? Response.json({}, { status: 429, headers: { "retry-after": "2" } })
        : Response.json({ id: 1 }));
      const profile = newClient().getUserProfile();
      await vi.advanceTimersByTimeAsync(1900);
      expect(requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      await expect(profile).resolves.toEqual({ id: 1 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes the token only when Canvas rejects the token itself", async () => {
    const refresh = vi.fn(async () => "new-token");
    const client = newClient();
    client.setOnUnauthorized(refresh);
    mockCanvas(() => Response.json({ errors: [{ message: "user authorisation required" }] }, { status: 401 }));
    await expect(client.getUserProfile()).rejects.toThrow("user authorisation required");
    expect(refresh).not.toHaveBeenCalled();

    mockCanvas((_url, _request, call) => call === 1
      ? Response.json({ errors: [{ message: "Invalid access token." }] }, { status: 401 })
      : Response.json({ id: 1 }));
    await expect(client.getUserProfile()).resolves.toEqual({ id: 1 });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("parallel requests in one client", () => {
  it("uses a token that another request already refreshed", async () => {
    let valid = "token-1";
    const refresh = vi.fn(async () => (valid = `token-${refresh.mock.calls.length + 1}`));
    const client = newClient();
    client.setOnUnauthorized(refresh);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const authorized = request.headers.get("authorization") === `Bearer ${valid}`;
      // The planner's 401 arrives after the other request has finished its refresh.
      if (!authorized && request.url.includes("planner")) await new Promise((resolve) => setTimeout(resolve, 30));
      return authorized ? Response.json([]) : Response.json({ errors: [{ message: "Invalid access token." }] }, { status: 401 });
    }));
    await expect(client.getDashboard()).resolves.toEqual({ dashboard_cards: [], planner_items: [] });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

describe("student fallbacks", () => {
  const modules = [{ id: 1, name: "Week 1", items: [
    { id: 11, type: "File", content_id: 501, title: "Slides.pdf", html_url: "u1" },
    { id: 12, type: "Page", page_url: "week-1", title: "Week 1", html_url: "u2" },
    { id: 13, type: "Page", page_url: "week-1", title: "Week 1", html_url: "u2" }
  ] }];

  it("lists files and pages from modules when the course hides those tabs", async () => {
    mockCanvas(routes({ "/courses/1/files": forbidden(), "/courses/1/modules": modules }));
    expect(await newClient().listFiles(1)).toEqual([
      { id: 501, display_name: "Slides.pdf", html_url: "u1", module_name: "Week 1", source: "modules" }
    ]);
    expect(await newClient().listPages(1)).toEqual([
      { url: "week-1", title: "Week 1", html_url: "u2", module_name: "Week 1", source: "modules" }
    ]);
  });

  it("keeps the Canvas error when modules have nothing either", async () => {
    mockCanvas(routes({ "/courses/1/files": forbidden(), "/courses/1/modules": [] }));
    await expect(newClient().listFiles(1)).rejects.toThrow("not authorised");
  });

  it("reads rubrics from assignments", async () => {
    const rubric_settings = { id: 7, title: "Essay", points_possible: 10 };
    mockCanvas(routes({
      "/courses/1/rubrics": forbidden(),
      "/courses/1/rubrics/7": forbidden(),
      "/courses/1/rubrics/8": forbidden(),
      "/courses/1/assignments": [{ id: 1, rubric_settings, rubric: [{ id: "a" }] }, { id: 2, rubric_settings, rubric: [{ id: "a" }] }, { id: 3 }]
    }));
    const expected = { id: 7, title: "Essay", points_possible: 10, data: [{ id: "a" }], assignment_ids: [1, 2], source: "assignments" };
    expect(await newClient().listRubrics(1)).toEqual([expected]);
    expect(await newClient().getRubric(1, 7)).toEqual(expected);
    await expect(newClient().getRubric(1, 8)).rejects.toThrow("not authorised");
  });

  it("finds anonymous discussions in the list", async () => {
    mockCanvas(routes({ "/courses/1/discussion_topics": [{ id: 5, title: "Q&A" }] }));
    expect(await newClient().getDiscussionTopic(1, 5)).toEqual({ id: 5, title: "Q&A" });
    await expect(newClient().getDiscussionTopic(1, 6)).rejects.toThrow("404");
  });
});

describe("endpoints", () => {
  it("asks Canvas for announcements only", async () => {
    mockCanvas(() => Response.json([]));
    await newClient().listAnnouncements("1");
    expect(requests[0].url.searchParams.get("only_announcements")).toBe("true");
  });

  it("does not send all_events with a date range, because Canvas then ignores the dates", async () => {
    mockCanvas(() => Response.json([]));
    await newClient().listCalendarEvents("2027-01-01", "2027-01-31");
    await newClient().listCalendarEvents();
    expect(requests.map((request) => request.url.searchParams.get("all_events"))).toEqual([null, "true"]);
    expect(requests[0].url.pathname).toBe("/api/v1/users/self/calendar_events");
  });

  it("builds the dashboard from cards and planner items", async () => {
    mockCanvas(routes({ "/dashboard/dashboard_cards": [{ id: 1 }], "/planner/items": [{ plannable_id: 2 }] }));
    expect(await newClient().getDashboard()).toEqual({ dashboard_cards: [{ id: 1 }], planner_items: [{ plannable_id: 2 }] });
  });

  it("returns the user's grade for each course", async () => {
    mockCanvas(routes({ "/courses": [
      { id: 1, name: "Algorithms", course_code: "COMP1", term: { name: "2026" }, enrollments: [{ type: "student", computed_current_score: 71.5 }] },
      { id: 2, name: "No enrollment", enrollments: [] }
    ] }));
    const grades = await newClient().getUserGrades();
    expect(grades).toHaveLength(1);
    expect(grades[0]).toMatchObject({ course_id: 1, course_name: "Algorithms", term: "2026", current_score: 71.5 });
  });

  it("asks for the user's own grades unless all_students is set", async () => {
    mockCanvas(() => Response.json([]));
    await newClient().getCourseGrades(1);
    await newClient().getCourseGrades(1, true);
    expect(requests.map((request) => request.url.searchParams.get("user_id"))).toEqual(["self", null]);
  });

  it("returns upcoming assignments in due order, within days_ahead and the limit", async () => {
    const item = (id: number, due_at: string | null, plannable_type = "assignment") =>
      ({ plannable_id: id, plannable_type, plannable_date: due_at, plannable: { title: `A${id}`, due_at: null }, submissions: { submitted: false } });
    mockCanvas(() => Response.json([
      item(3, "2027-01-03T00:00:00Z"), item(1, "2027-01-01T00:00:00Z"), item(4, null), item(5, "2027-01-01T00:00:00Z", "calendar_event"), item(2, "2027-01-02T00:00:00Z")
    ]));
    const upcoming = await newClient().getUpcomingAssignments(2, 14);
    expect(upcoming.map((entry) => entry.id)).toEqual([1, 2]);
    expect(upcoming[0].due_at).toBe("2027-01-01T00:00:00Z");
    const { searchParams } = requests[0].url;
    const days = (Date.parse(searchParams.get("end_date")!) - Date.parse(searchParams.get("start_date")!)) / 86_400_000;
    expect(days).toBe(14);
  });

  it("summarises only graded assignments", async () => {
    mockCanvas(routes({
      "/courses/1/assignments": [
        { id: 1, points_possible: 10, submission: { score: 8 } },
        { id: 2, points_possible: 20, submission: { score: 0 } },
        { id: 3, points_possible: 50, submission: { score: null } },
        { id: 4, points_possible: 50, submission: { score: 50, excused: true } }
      ],
      "/courses/2/assignments": []
    }));
    expect(await newClient().getCourseGradeSummary(1)).toEqual({ earned: 8, possible: 30, percentage: 26.7, graded_assignments: 2, total_assignments: 4 });
    expect(await newClient().getCourseGradeSummary(2)).toMatchObject({ percentage: null, total_assignments: 0 });
  });
});
