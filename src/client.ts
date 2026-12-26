// src/client.ts

import axios, { AxiosInstance, AxiosError } from 'axios';
import { 
  CanvasCourse, 
  CanvasAssignment,
  CanvasSubmission,
  CanvasUser,
  CanvasEnrollment,
  CreateCourseArgs,
  UpdateCourseArgs,
  CreateAssignmentArgs,
  UpdateAssignmentArgs,
  SubmitGradeArgs,
  EnrollUserArgs,
  CanvasAPIError,
  CanvasDiscussionTopic,
  CanvasModule,
  CanvasModuleItem,
  CanvasQuiz,
  CanvasAnnouncement,
  CanvasUserProfile,
  CanvasScope,
  CanvasAssignmentSubmission,
  CanvasPage,
  CanvasCalendarEvent,
  CanvasRubric,
  CanvasAssignmentGroup,
  CanvasConversation,
  CanvasNotification,
  CanvasFile,
  CanvasSyllabus,
  CanvasDashboard,
  SubmitAssignmentArgs,
  FileUploadArgs,
  CanvasAccount,
  CreateUserArgs,
  CanvasAccountReport,
  CreateReportArgs,
  ListAccountCoursesArgs,
  ListAccountUsersArgs
} from './types.js';

const USER_AGENT = 'canvas-mcp-server (+https://github.com/Drastixs/mcp-canvas-lms)';
const PAGE_SIZE = 100;
const MAX_RETRY_AFTER_MS = 10_000;
const MAX_AUTH_WAIT_MS = 6_000;
const DAY_MS = 24 * 60 * 60 * 1000;

export class CanvasClient {
  private client: AxiosInstance;
  private baseURL: string;
  private maxRetries: number = 3;
  private retryDelay: number = 1000;
  // How many times one request may refresh the token after a 401.
  private authRetries: number = 1;
  private onUnauthorized?: () => Promise<string | null>;
  private refreshPromise: Promise<string | null> | null = null;
  private refreshedAuthorization?: string;

  constructor(
    token: string | undefined,
    domain: string,
    options?: { maxRetries?: number; retryDelay?: number; timeout?: number; adapter?: 'fetch'; authRetries?: number }
  ) {
    this.baseURL = `https://${domain}/api/v1`;
    this.maxRetries = options?.maxRetries ?? 3;
    this.retryDelay = options?.retryDelay ?? 1000;
    this.authRetries = options?.authRetries ?? 1;

    this.client = axios.create({
      baseURL: this.baseURL,
      headers: {
        'Authorization': token ? `Bearer ${token}` : '',
        'Content-Type': 'application/json',
        // Workers send no User-Agent by default, and Canvas rejects some requests without one.
        'User-Agent': USER_AGENT
      },
      timeout: options?.timeout ?? 30000,
      // Workers have no Node http module; axios then needs its fetch adapter.
      // Axios defaults fetch's cache mode to 'default', which Workers reject.
      ...(options?.adapter ? { adapter: options.adapter, fetchOptions: { cache: 'no-store' } } : {})
    });

    this.setupInterceptors();
  }

  updateToken(newToken: string): void {
    this.client.defaults.headers.common['Authorization'] = `Bearer ${newToken}`;
  }

  setOnUnauthorized(handler: () => Promise<string | null>): void {
    this.onUnauthorized = handler;
  }

  private setupInterceptors(): void {
    // Request interceptor for logging
    this.client.interceptors.request.use(
      (config) => {
        console.error(`[Canvas API] ${config.method?.toUpperCase()} ${config.url}`);
        // Canvas returns 10 items per page by default. Larger pages need fewer requests.
        if (config.method?.toLowerCase() === 'get' && !/[?&]per_page=/.test(config.url ?? '')) {
          config.params = { per_page: PAGE_SIZE, ...config.params };
        }
        return config;
      },
      (error) => {
        console.error('[Canvas API] Request error:', error.message || error);
        return Promise.reject(error);
      }
    );

    // Response interceptor for pagination and retry logic
    this.client.interceptors.response.use(
      async (response) => {
        const { headers, data } = response;
        const linkHeader = headers.link;
        const contentType = String(headers['content-type'] ?? '');

        // Only the first request follows the "next" links. The page requests it makes
        // also pass through here, and must not follow the links again.
        const isPageRequest = (response.config as any).__isPageRequest === true;
        if (!isPageRequest && Array.isArray(data) && linkHeader && contentType.includes('application/json')) {
          const allData = [...data];
          let nextUrl = this.getNextPageUrl(linkHeader);

          while (nextUrl) {
            const nextResponse = await this.client.get(nextUrl, { __isPageRequest: true } as any);
            allData.push(...nextResponse.data);
            nextUrl = this.getNextPageUrl(nextResponse.headers.link ?? '');
          }

          response.data = allData;
        }

        return response;
      },
      async (error: AxiosError) => {
        const config = error.config as any;

        // 401 interception: attempt token refresh before retrying
        // Canvas cancels the previous access token on every refresh. When two
        // stateless requests refresh the same refresh token at the same time,
        // one of them can get a 401 again, so more than one retry is allowed.
        if (this.isTokenRejected(error) && config && (config.__authRetries ?? 0) < this.authRetries && this.onUnauthorized) {
          config.__authRetries = (config.__authRetries ?? 0) + 1;
          if (config.__authRetries > 1) {
            // Random waits that grow, so parallel requests stop cancelling each other's tokens.
            const maxWait = Math.min(MAX_AUTH_WAIT_MS, 250 * 2 ** config.__authRetries);
            await this.sleep(100 + Math.floor(Math.random() * maxWait));
          }

          // Another request of this client already got a newer token. A second
          // refresh would cancel that token, so use it.
          const currentAuthorization = this.client.defaults.headers.common['Authorization'];
          if (!this.refreshPromise && this.refreshedAuthorization &&
              this.refreshedAuthorization === currentAuthorization &&
              config.headers['Authorization'] !== currentAuthorization) {
            config.headers['Authorization'] = currentAuthorization;
            return this.client.request(config);
          }

          // Mutex: if a refresh is already in flight, wait for it
          if (!this.refreshPromise) {
            this.refreshPromise = this.onUnauthorized().finally(() => {
              this.refreshPromise = null;
            });
          }

          const newToken = await this.refreshPromise;
          if (newToken) {
            this.updateToken(newToken);
            this.refreshedAuthorization = `Bearer ${newToken}`;
            config.headers['Authorization'] = `Bearer ${newToken}`;
            return this.client.request(config);
          }
        }

        // Retry logic for specific errors
        if (this.shouldRetry(error) && config && (config.__retryCount ?? 0) < this.maxRetries) {
          config.__retryCount = (config.__retryCount ?? 0) + 1;
          
          // Retry-After is in seconds. An HTTP date or a missing header uses the backoff.
          const retryAfter = Number(error.response?.headers?.['retry-after'] || NaN);
          const delay = Number.isFinite(retryAfter)
            ? Math.min(retryAfter * 1000, MAX_RETRY_AFTER_MS)
            : this.retryDelay * Math.pow(2, config.__retryCount - 1); // Exponential backoff
          console.error(`[Canvas API] Retrying request (${config.__retryCount}/${this.maxRetries}) after ${delay}ms`);
          
          await this.sleep(delay);
          return this.client.request(config);
        }

        // Transform error with better handling for non-JSON responses
        if (error.response) {
          const { status, data, headers } = error.response;
          const contentType = headers?.['content-type'] || 'unknown';
          console.error(`[Canvas API] Error response: ${status}, Content-Type: ${contentType}, Data type: ${typeof data}`);
          
          let errorMessage: string;
          
          try {
            // Check if data is already a string (HTML error pages, plain text, etc.)
            if (typeof data === 'string') {
              errorMessage = data.length > 200 ? data.substring(0, 200) + '...' : data;
            } else if (data && typeof data === 'object') {
              // Handle structured Canvas API error responses
              if ((data as any)?.message) {
                errorMessage = (data as any).message;
              } else if ((data as any)?.errors && Array.isArray((data as any).errors)) {
                errorMessage = (data as any).errors.map((err: any) => err.message || err).join(', ');
              } else {
                errorMessage = JSON.stringify(data);
              }
            } else {
              errorMessage = String(data);
            }
          } catch (jsonError) {
            // Fallback if JSON operations fail
            errorMessage = String(data);
          }
          
          throw new CanvasAPIError(
            `Canvas API Error (${status}): ${errorMessage}`, 
            status, 
            data
          );
        }
        
        // Handle network errors or other issues
        if (error.request) {
          console.error('[Canvas API] Network error - no response received:', error.message);
          throw new CanvasAPIError(
            `Network error: ${error.message}`,
            0,
            null
          );
        }
        
        console.error('[Canvas API] Unexpected error:', error.message);
        // Do not rethrow the AxiosError: its config holds the Authorization header.
        throw new CanvasAPIError(`Unexpected error: ${error.message}`, 0, null);
      }
    );
  }

  private shouldRetry(error: AxiosError): boolean {
    const status = error.response?.status;
    if (status === 429) return true; // Rate limited: always safe to retry
    // Canvas may have processed a failed write, so only repeat reads.
    const method = error.config?.method?.toUpperCase();
    return (status === undefined || status >= 500) && (method === 'GET' || method === 'HEAD');
  }

  // Canvas also uses 401 for "you may not see this". A new token does not help then.
  private isTokenRejected(error: AxiosError): boolean {
    if (error.response?.status !== 401) return false;
    return !!error.response.headers?.['www-authenticate'] || /access token/i.test(JSON.stringify(error.response.data ?? ''));
  }

  /** Runs `fallback` when Canvas hides the main endpoint from students (401, 403 or 404). */
  private async withStudentFallback<T>(primary: () => Promise<T>, fallback: () => Promise<T | undefined>): Promise<T> {
    try {
      return await primary();
    } catch (error) {
      if (!(error instanceof CanvasAPIError) || ![401, 403, 404].includes(error.statusCode ?? 0)) throw error;
      const result = await fallback().catch(() => undefined);
      if (result === undefined) throw error;
      return result;
    }
  }

  private async listModuleItemsOfType(courseId: number, type: string): Promise<any[]> {
    const modules = await this.listModules(courseId);
    return modules.flatMap((module: any) =>
      (module.items ?? [])
        .filter((item: any) => item.type === type)
        .map((item: any) => ({ ...item, module_name: module.name }))
    );
  }

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  private getNextPageUrl(linkHeader: string): string | null {
    const links = linkHeader.split(',');
    const nextLink = links.find(link => link.includes('rel="next"'));
    if (!nextLink) return null;

    const match = nextLink.match(/<(.+?)>/);
    return match ? match[1] : null;
  }

  // ---------------------
  // RAW REQUEST (generic escape hatch for canvas_api)
  // ---------------------
  async rawRequest(method: string, path: string, params?: Record<string, unknown>, body?: unknown): Promise<any> {
    const url = path.startsWith('/api/') ? `${this.baseURL.replace(/\/api\/v1$/, "")}${path}` : `/${path.replace(/^\/+/, '').replace(/^api\/v1\//, '')}`;
    const response = await this.client.request({ method, url, params, data: body });
    return response.data;
  }

  // ---------------------
  // HEALTH CHECK
  // ---------------------
  async healthCheck(): Promise<{ status: 'ok' | 'error'; timestamp: string; user?: any }> {
    try {
      const user = await this.getUserProfile();
      return {
        status: 'ok',
        timestamp: new Date().toISOString(),
        user: { id: user.id, name: user.name }
      };
    } catch (error) {
      return {
        status: 'error',
        timestamp: new Date().toISOString()
      };
    }
  }

  // ---------------------
  // COURSES (Enhanced)
  // ---------------------
  async listCourses(includeEnded: boolean = false): Promise<CanvasCourse[]> {
    const params: any = {
      include: ['term', 'course_progress']
    };
    
    if (!includeEnded) {
      params.state = ['available', 'completed'];
    }

    const response = await this.client.get('/courses', { params });
    return response.data;
  }

  async getCourse(courseId: number): Promise<CanvasCourse> {
    const response = await this.client.get(`/courses/${courseId}`, {
      params: {
        include: ['total_students', 'teachers', 'term', 'course_progress', 'sections']
      }
    });
    return response.data;
  }

  async createCourse(args: CreateCourseArgs): Promise<CanvasCourse> {
    const { account_id, ...courseData } = args;
    const response = await this.client.post(`/accounts/${account_id}/courses`, {
      course: courseData
    });
    return response.data;
  }

  async updateCourse(args: UpdateCourseArgs): Promise<CanvasCourse> {
    const { course_id, ...courseData } = args;
    const response = await this.client.put(`/courses/${course_id}`, {
      course: courseData
    });
    return response.data;
  }

  async deleteCourse(courseId: number): Promise<void> {
    await this.client.delete(`/courses/${courseId}`);
  }

  // ---------------------
  // ASSIGNMENTS (Enhanced)
  // ---------------------
  async listAssignments(courseId: number, includeSubmissions: boolean = false): Promise<CanvasAssignment[]> {
    const params: any = {
      include: []
    };
    
    if (includeSubmissions) {
      params.include.push('submission');
    }

    const response = await this.client.get(`/courses/${courseId}/assignments`, { params });
    return response.data;
  }

/** Unweighted points over the assignments that have a score. */
  async getCourseGradeSummary(courseId: number): Promise<{
    earned: number; possible: number; percentage: number | null; graded_assignments: number; total_assignments: number;
  }> {
    const assignments = await this.listAssignments(courseId, true) as Array<CanvasAssignment & {
      submission?: { score?: number | null; excused?: boolean | null };
      omit_from_final_grade?: boolean;
    }>;
    const graded = assignments.filter((assignment) =>
      typeof assignment.submission?.score === 'number' && !assignment.submission.excused && !assignment.omit_from_final_grade
    );
    const earned = graded.reduce((sum, assignment) => sum + (assignment.submission?.score ?? 0), 0);
    const possible = graded.reduce((sum, assignment) => sum + (assignment.points_possible ?? 0), 0);

    return {
      earned,
      possible,
      percentage: possible > 0 ? Math.round((earned / possible) * 1000) / 10 : null,
      graded_assignments: graded.length,
      total_assignments: assignments.length
    };
  }

  async getAssignment(courseId: number, assignmentId: number, includeSubmission: boolean = false): Promise<CanvasAssignment> {
    const params: any = {
      include: ['assignment_group', 'rubric']
    };
    
    if (includeSubmission) {
      params.include.push('submission');
    }

    const response = await this.client.get(`/courses/${courseId}/assignments/${assignmentId}`, { params });
    return response.data;
  }

  async createAssignment(args: CreateAssignmentArgs): Promise<CanvasAssignment> {
    const { course_id, ...assignmentData } = args;
    const response = await this.client.post(`/courses/${course_id}/assignments`, {
      assignment: assignmentData
    });
    return response.data;
  }

  async updateAssignment(args: UpdateAssignmentArgs): Promise<CanvasAssignment> {
    const { course_id, assignment_id, ...assignmentData } = args;
    const response = await this.client.put(
      `/courses/${course_id}/assignments/${assignment_id}`,
      { assignment: assignmentData }
    );
    return response.data;
  }

  async deleteAssignment(courseId: number, assignmentId: number): Promise<void> {
    await this.client.delete(`/courses/${courseId}/assignments/${assignmentId}`);
  }

  // ---------------------
  // ASSIGNMENT GROUPS
  // ---------------------
  async listAssignmentGroups(courseId: number): Promise<CanvasAssignmentGroup[]> {
    const response = await this.client.get(`/courses/${courseId}/assignment_groups`, {
      params: {
        include: ['assignments']
      }
    });
    return response.data;
  }

  async getAssignmentGroup(courseId: number, groupId: number): Promise<CanvasAssignmentGroup> {
    const response = await this.client.get(`/courses/${courseId}/assignment_groups/${groupId}`, {
      params: {
        include: ['assignments']
      }
    });
    return response.data;
  }

  // ---------------------
  // SUBMISSIONS (Enhanced for Students)
  // ---------------------
  async getSubmissions(courseId: number, assignmentId: number): Promise<CanvasSubmission[]> {
    const response = await this.client.get(
      `/courses/${courseId}/assignments/${assignmentId}/submissions`,
      {
        params: {
          include: ['submission_comments', 'rubric_assessment', 'assignment']
        }
      }
    );
    return response.data;
  }

  async getSubmission(courseId: number, assignmentId: number, userId: number | 'self' = 'self'): Promise<CanvasSubmission> {
    const response = await this.client.get(
      `/courses/${courseId}/assignments/${assignmentId}/submissions/${userId}`,
      {
        params: {
          include: ['submission_comments', 'rubric_assessment', 'assignment']
        }
      }
    );
    return response.data;
  }

  async submitGrade(args: SubmitGradeArgs): Promise<CanvasSubmission> {
    const { course_id, assignment_id, user_id, grade, comment } = args;
    const response = await this.client.put(
      `/courses/${course_id}/assignments/${assignment_id}/submissions/${user_id}`, {
      submission: {
        posted_grade: grade,
        comment: comment ? { text_comment: comment } : undefined
      }
    });
    return response.data;
  }

  // Student submission with file support
  async submitAssignment(args: SubmitAssignmentArgs): Promise<CanvasAssignmentSubmission> {
    const { course_id, assignment_id, submission_type, body, url, file_ids } = args;
    
    const submissionData: any = {
      submission_type
    };

    if (body) submissionData.body = body;
    if (url) submissionData.url = url;
    if (file_ids && file_ids.length > 0) submissionData.file_ids = file_ids;

    const response = await this.client.post(
      `/courses/${course_id}/assignments/${assignment_id}/submissions`,
      { submission: submissionData }
    );
    return response.data;
  }

  // ---------------------
  // FILES (Enhanced)
  // ---------------------
async listFiles(courseId: number, folderId?: number): Promise<CanvasFile[]> {
    if (folderId) {
      return (await this.client.get(`/folders/${folderId}/files`)).data;
    }
    return this.withStudentFallback<any[]>(
      async () => (await this.client.get(`/courses/${courseId}/files`)).data,
      async () => {
        // Many courses hide the Files tab. Files linked in modules are still readable.
        const files = (await this.listModuleItemsOfType(courseId, 'File')).map((item) => ({
          id: item.content_id,
          display_name: item.title,
          html_url: item.html_url,
          module_name: item.module_name,
          source: 'modules'
        }));
        return files.length > 0 ? [...new Map(files.map((file) => [file.id, file])).values()] : undefined;
      }
    );
  }

  async getFile(fileId: number): Promise<CanvasFile> {
    const response = await this.client.get(`/files/${fileId}`);
    return response.data;
  }

  async uploadFile(args: FileUploadArgs): Promise<CanvasFile> {
    const { course_id, folder_id, name, size } = args;
    
    // Step 1: Get upload URL
    const uploadEndpoint = folder_id 
      ? `/folders/${folder_id}/files`
      : `/courses/${course_id}/files`;
      
    const uploadResponse = await this.client.post(uploadEndpoint, {
      name,
      size,
      content_type: args.content_type || 'application/octet-stream'
    });

    // Note: Actual file upload would require multipart form data handling
    // This is a simplified version - in practice, you'd need to handle the 
    // two-step upload process Canvas uses
    return uploadResponse.data;
  }

  async listFolders(courseId: number): Promise<any[]> {
    const response = await this.client.get(`/courses/${courseId}/folders`);
    return response.data;
  }

  // ---------------------
  // PAGES
  // ---------------------
async listPages(courseId: number): Promise<CanvasPage[]> {
    return this.withStudentFallback<any[]>(
      async () => (await this.client.get(`/courses/${courseId}/pages`)).data,
      async () => {
        // Many courses hide the Pages tab. Pages linked in modules are still readable.
        const pages = (await this.listModuleItemsOfType(courseId, 'Page')).map((item) => ({
          url: item.page_url,
          title: item.title,
          html_url: item.html_url,
          module_name: item.module_name,
          source: 'modules'
        }));
        return pages.length > 0 ? [...new Map(pages.map((page) => [page.url, page])).values()] : undefined;
      }
    );
  }

  async getPage(courseId: number, pageUrl: string): Promise<CanvasPage> {
    const response = await this.client.get(`/courses/${courseId}/pages/${pageUrl}`);
    return response.data;
  }

  // ---------------------
  // CALENDAR EVENTS
  // ---------------------
  async listCalendarEvents(startDate?: string, endDate?: string): Promise<CanvasCalendarEvent[]> {
    const params: any = { type: 'event' };

    // all_events makes Canvas ignore the dates.
    if (!startDate && !endDate) params.all_events = true;
    if (startDate) params.start_date = startDate;
    if (endDate) params.end_date = endDate;

    // Canvas answers /calendar_events with a 500 when the request comes from a Worker.
    // This route returns the same events and works from both runtimes.
    const response = await this.client.get('/users/self/calendar_events', { params });
    return response.data;
  }

async getUpcomingAssignments(limit: number = 10, daysAhead: number = 7): Promise<any[]> {
    // /users/self/upcoming_events only looks one week ahead, so use the planner.
    const items = await this.listPlannerItems(daysAhead);
    return items
      .filter((item: any) => ['assignment', 'quiz', 'sub_assignment'].includes(item.plannable_type) && item.plannable_date)
      .sort((a: any, b: any) => Date.parse(a.plannable_date) - Date.parse(b.plannable_date))
      .slice(0, limit)
      .map((item: any) => ({
        id: item.plannable_id,
        type: item.plannable_type,
        title: item.plannable.title,
        // plannable.due_at is often null for students. plannable_date is the user's own due date.
        due_at: item.plannable_date,
        points_possible: item.plannable.points_possible,
        course_id: item.course_id,
        course_name: item.context_name,
        submitted: item.submissions ? !!item.submissions.submitted : undefined,
        html_url: item.html_url
      }));
  }

  private async listPlannerItems(daysAhead: number): Promise<any[]> {
    const now = Date.now();
    const response = await this.client.get('/planner/items', {
      params: {
        start_date: new Date(now).toISOString(),
        end_date: new Date(now + daysAhead * DAY_MS).toISOString()
      }
    });
    return response.data;
  }

  // ---------------------
  // RUBRICS
  // ---------------------
async listRubrics(courseId: number): Promise<CanvasRubric[]> {
    return this.withStudentFallback<any[]>(
      async () => (await this.client.get(`/courses/${courseId}/rubrics`)).data,
      () => this.listAssignmentRubrics(courseId)
    );
  }

  // Students cannot use the rubrics endpoints, but assignments include their rubric.
  private async listAssignmentRubrics(courseId: number): Promise<any[]> {
    const rubrics = new Map<number, any>();
    for (const assignment of await this.listAssignments(courseId) as any[]) {
      const settings = assignment.rubric_settings;
      if (!settings?.id) continue;
      const rubric = rubrics.get(settings.id) ?? {
        id: settings.id,
        title: settings.title,
        points_possible: settings.points_possible,
        data: assignment.rubric,
        assignment_ids: [],
        source: 'assignments'
      };
      rubric.assignment_ids.push(assignment.id);
      rubrics.set(settings.id, rubric);
    }
    return [...rubrics.values()];
  }

async getRubric(courseId: number, rubricId: number): Promise<CanvasRubric> {
    return this.withStudentFallback<any>(
      async () => (await this.client.get(`/courses/${courseId}/rubrics/${rubricId}`)).data,
      async () => (await this.listAssignmentRubrics(courseId)).find((rubric) => rubric.id === rubricId)
    );
  }

  // ---------------------
  // DASHBOARD
  // ---------------------
async getDashboard(): Promise<CanvasDashboard> {
    // Canvas has no single dashboard endpoint: join the course cards and the next two weeks.
    const [dashboard_cards, planner_items] = await Promise.all([this.getDashboardCards(), this.listPlannerItems(14)]);
    return { dashboard_cards, planner_items };
  }

  async getDashboardCards(): Promise<any[]> {
    const response = await this.client.get('/dashboard/dashboard_cards');
    return response.data;
  }

  // ---------------------
  // SYLLABUS
  // ---------------------
  async getSyllabus(courseId: number): Promise<CanvasSyllabus> {
    const response = await this.client.get(`/courses/${courseId}`, {
      params: {
        include: ['syllabus_body']
      }
    });
    return {
      course_id: courseId,
      syllabus_body: response.data.syllabus_body
    };
  }

  // ---------------------
  // CONVERSATIONS/MESSAGING
  // ---------------------
  async listConversations(): Promise<CanvasConversation[]> {
    const response = await this.client.get('/conversations');
    return response.data;
  }

  async getConversation(conversationId: number): Promise<CanvasConversation> {
    const response = await this.client.get(`/conversations/${conversationId}`);
    return response.data;
  }

  async createConversation(recipients: string[], body: string, subject?: string): Promise<CanvasConversation> {
    const response = await this.client.post('/conversations', {
      recipients,
      body,
      subject
    });
    return response.data;
  }

  // ---------------------
  // NOTIFICATIONS
  // ---------------------
  async listNotifications(): Promise<CanvasNotification[]> {
    const response = await this.client.get('/users/self/activity_stream');
    return response.data;
  }

  // ---------------------
  // USERS AND ENROLLMENTS (Enhanced)
  // ---------------------
  async listUsers(courseId: number): Promise<CanvasUser[]> {
    const response = await this.client.get(`/courses/${courseId}/users`, {
      params: {
        include: ['email', 'enrollments', 'avatar_url']
      }
    });
    return response.data;
  }

  async getEnrollments(courseId: number): Promise<CanvasEnrollment[]> {
    const response = await this.client.get(`/courses/${courseId}/enrollments`);
    return response.data;
  }

  async enrollUser(args: EnrollUserArgs): Promise<CanvasEnrollment> {
    const { course_id, user_id, role = 'StudentEnrollment', enrollment_state = 'active' } = args;
    const response = await this.client.post(`/courses/${course_id}/enrollments`, {
      enrollment: {
        user_id,
        type: role,
        enrollment_state
      }
    });
    return response.data;
  }

  async unenrollUser(courseId: number, enrollmentId: number): Promise<void> {
    await this.client.delete(`/courses/${courseId}/enrollments/${enrollmentId}`);
  }

  // ---------------------
  // GRADES (Enhanced)
  // ---------------------
async getCourseGrades(courseId: number, allStudents: boolean = false): Promise<CanvasEnrollment[]> {
    const response = await this.client.get(`/courses/${courseId}/enrollments`, {
      params: allStudents ? { type: ['StudentEnrollment'] } : { user_id: 'self' }
    });
    return response.data;
  }

async getUserGrades(): Promise<any[]> {
    const response = await this.client.get('/courses', {
      params: { include: ['total_scores', 'term'], state: ['available', 'completed'] }
    });
    return response.data
      .filter((course: any) => course.enrollments?.length)
      .map((course: any) => {
        const enrollment = course.enrollments.find((entry: any) => entry.type === 'student') ?? course.enrollments[0];
        return {
          course_id: course.id,
          course_name: course.name,
          course_code: course.course_code,
          term: course.term?.name,
          enrollment_type: enrollment.type,
          current_score: enrollment.computed_current_score,
          current_grade: enrollment.computed_current_grade,
          final_score: enrollment.computed_final_score,
          final_grade: enrollment.computed_final_grade
        };
      });
  }

  // ---------------------
  // USER PROFILE (Enhanced)
  // ---------------------
  async getUserProfile(): Promise<CanvasUserProfile> {
    const response = await this.client.get('/users/self/profile');
    return response.data;
  }

  async updateUserProfile(profileData: Partial<CanvasUserProfile>): Promise<CanvasUserProfile> {
    const response = await this.client.put('/users/self', {
      user: profileData
    });
    return response.data;
  }

  // ---------------------
  // STUDENT COURSES (Enhanced)
  // ---------------------
  async listStudentCourses(): Promise<CanvasCourse[]> {
    const response = await this.client.get('/courses', {
      params: {
        include: ['enrollments', 'total_students', 'term', 'course_progress'],
        enrollment_state: 'active'
      }
    });
    return response.data;
  }

  // ---------------------
  // MODULES (Enhanced)
  // ---------------------
  async listModules(courseId: number): Promise<CanvasModule[]> {
    const response = await this.client.get(`/courses/${courseId}/modules`, {
      params: {
        include: ['items']
      }
    });
    return response.data;
  }

  async getModule(courseId: number, moduleId: number): Promise<CanvasModule> {
    const response = await this.client.get(`/courses/${courseId}/modules/${moduleId}`, {
      params: {
        include: ['items']
      }
    });
    return response.data;
  }

  async listModuleItems(courseId: number, moduleId: number): Promise<CanvasModuleItem[]> {
    const response = await this.client.get(`/courses/${courseId}/modules/${moduleId}/items`, {
      params: {
        include: ['content_details']
      }
    });
    return response.data;
  }

  async getModuleItem(courseId: number, moduleId: number, itemId: number): Promise<CanvasModuleItem> {
    const response = await this.client.get(`/courses/${courseId}/modules/${moduleId}/items/${itemId}`, {
      params: {
        include: ['content_details']
      }
    });
    return response.data;
  }

  async markModuleItemComplete(courseId: number, moduleId: number, itemId: number): Promise<void> {
    await this.client.put(`/courses/${courseId}/modules/${moduleId}/items/${itemId}/done`);
  }

  // ---------------------
  // DISCUSSION TOPICS (Enhanced)
  // ---------------------
  async listDiscussionTopics(courseId: number): Promise<CanvasDiscussionTopic[]> {
    const response = await this.client.get(`/courses/${courseId}/discussion_topics`);
    return response.data;
  }

async getDiscussionTopic(courseId: number, topicId: number): Promise<CanvasDiscussionTopic> {
    return this.withStudentFallback<any>(
      async () => (await this.client.get(`/courses/${courseId}/discussion_topics/${topicId}`, {
        params: { include: ['assignment'] }
      })).data,
      // Canvas returns 404 for a single anonymous discussion, but still lists it.
      async () => (await this.listDiscussionTopics(courseId)).find((topic) => topic.id === topicId)
    );
  }

  async postToDiscussion(courseId: number, topicId: number, message: string): Promise<any> {
    const response = await this.client.post(`/courses/${courseId}/discussion_topics/${topicId}/entries`, {
      message
    });
    return response.data;
  }

  // ---------------------
  // ANNOUNCEMENTS (Enhanced)
  // ---------------------
  async listAnnouncements(courseId: string): Promise<CanvasAnnouncement[]> {
    const response = await this.client.get(`/courses/${courseId}/discussion_topics`, {
      params: {
        only_announcements: true
      }
    });
    return response.data;
  }

  // ---------------------
  // QUIZZES (Enhanced)
  // ---------------------
  async listQuizzes(courseId: string): Promise<CanvasQuiz[]> {
    const response = await this.client.get(`/courses/${courseId}/quizzes`);
    return response.data;
  }

  async getQuiz(courseId: string, quizId: number): Promise<CanvasQuiz> {
    const response = await this.client.get(`/courses/${courseId}/quizzes/${quizId}`);
    return response.data;
  }

  async createQuiz(courseId: number, quizData: Partial<CanvasQuiz>): Promise<CanvasQuiz> {
    const response = await this.client.post(`/courses/${courseId}/quizzes`, {
      quiz: quizData
    });
    return response.data;
  }

  async updateQuiz(courseId: number, quizId: number, quizData: Partial<CanvasQuiz>): Promise<CanvasQuiz> {
    const response = await this.client.put(`/courses/${courseId}/quizzes/${quizId}`, {
      quiz: quizData
    });
    return response.data;
  }

  async deleteQuiz(courseId: number, quizId: number): Promise<void> {
    await this.client.delete(`/courses/${courseId}/quizzes/${quizId}`);
  }

  async startQuizAttempt(courseId: number, quizId: number): Promise<any> {
    const response = await this.client.post(`/courses/${courseId}/quizzes/${quizId}/submissions`);
    return response.data;
  }

  async submitQuizAttempt(courseId: number, quizId: number, submissionId: number, answers: any): Promise<any> {
    const response = await this.client.post(
      `/courses/${courseId}/quizzes/${quizId}/submissions/${submissionId}/complete`,
      { quiz_submissions: [{ attempt: 1, questions: answers }] }
    );
    return response.data;
  }

  // ---------------------
  // SCOPES (Enhanced)
  // ---------------------
  async listTokenScopes(accountId: number, groupBy?: string): Promise<CanvasScope[]> {
    const params: Record<string, string> = {};
    if (groupBy) {
      params.group_by = groupBy;
    }

    const response = await this.client.get(`/accounts/${accountId}/scopes`, { params });
    return response.data;
  }

  // ---------------------
  // ACCOUNT MANAGEMENT (New)
  // ---------------------
  async getAccount(accountId: number): Promise<CanvasAccount> {
    const response = await this.client.get(`/accounts/${accountId}`);
    return response.data;
  }

  async listAccountCourses(args: ListAccountCoursesArgs): Promise<CanvasCourse[]> {
    const { account_id, ...params } = args;
    const response = await this.client.get(`/accounts/${account_id}/courses`, { params });
    return response.data;
  }

  async listAccountUsers(args: ListAccountUsersArgs): Promise<CanvasUser[]> {
    const { account_id, ...params } = args;
    const response = await this.client.get(`/accounts/${account_id}/users`, { params });
    return response.data;
  }

  async createUser(args: CreateUserArgs): Promise<CanvasUser> {
    const { account_id, ...userData } = args;
    const response = await this.client.post(`/accounts/${account_id}/users`, userData);
    return response.data;
  }

  async listSubAccounts(accountId: number): Promise<CanvasAccount[]> {
    const response = await this.client.get(`/accounts/${accountId}/sub_accounts`);
    return response.data;
  }

  // ---------------------
  // ACCOUNT REPORTS (New)
  // ---------------------
  async getAccountReports(accountId: number): Promise<any[]> {
    const response = await this.client.get(`/accounts/${accountId}/reports`);
    return response.data;
  }

  async createAccountReport(args: CreateReportArgs): Promise<CanvasAccountReport> {
    const { account_id, report, parameters } = args;
    const response = await this.client.post(`/accounts/${account_id}/reports/${report}`, {
      parameters: parameters || {}
    });
    return response.data;
  }

  async getAccountReport(accountId: number, reportType: string, reportId: number): Promise<CanvasAccountReport> {
    const response = await this.client.get(`/accounts/${accountId}/reports/${reportType}/${reportId}`);
    return response.data;
  }
}