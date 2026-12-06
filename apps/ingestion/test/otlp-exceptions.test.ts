import { describe, expect, it } from 'vitest';
import { toExceptions } from '../src/otlp/stacktrace.ts';
import { translateLogs, translateTraces } from '../src/otlp/translate.ts';

/** Stack traces as the runtimes print them (what OTel puts in `exception.stacktrace`). */
const DOTNET = `System.InvalidOperationException: Order 42 could not be saved
 ---> Npgsql.PostgresException (0x80004005): 23505: duplicate key value violates unique constraint "orders_pkey"
   at Npgsql.Internal.NpgsqlConnector.ReadMessageLong(Boolean async, DataRowLoadingMode dataRowLoadingMode, Boolean readingNotifications, Boolean isReadingPrependedMessage)
   at Npgsql.NpgsqlDataReader.NextResult(Boolean async, Boolean isConsuming, CancellationToken cancellationToken)
   at Shop.Data.OrderRepository.InsertAsync(Order order) in /src/Shop.Data/OrderRepository.cs:line 31
   --- End of inner exception stack trace ---
   at Shop.Api.Services.OrderService.<CreateAsync>d__4.MoveNext() in /src/Shop.Api/Services/OrderService.cs:line 57
--- End of stack trace from previous location ---
   at Shop.Api.Controllers.OrdersController.Create(CreateOrder body) in /src/Shop.Api/Controllers/OrdersController.cs:line 22
   at lambda_method5(Closure, Object)
   at Microsoft.AspNetCore.Mvc.Infrastructure.ActionMethodExecutor.AwaitableObjectResultExecutor.Execute(ActionContext actionContext, IActionResultTypeMapper mapper, ObjectMethodExecutor executor, Object controller, Object[] arguments)
   at Microsoft.AspNetCore.Routing.EndpointMiddleware.<Invoke>g__AwaitRequestTask|7_0(Endpoint endpoint, Task requestTask, ILogger logger)`;

const JAVA = `java.lang.IllegalStateException: Order 42 could not be saved
\tat com.shop.orders.OrderService.create(OrderService.java:57)
\tat com.shop.orders.OrderController.create(OrderController.java:22)
\tat java.base/jdk.internal.reflect.DirectMethodHandleAccessor.invoke(DirectMethodHandleAccessor.java:103)
\tat org.springframework.web.servlet.FrameworkServlet.service(FrameworkServlet.java:885)
\tat java.base/java.lang.Thread.run(Thread.java:1583)
Caused by: java.sql.SQLException: duplicate key
\tat org.postgresql.jdbc.PgStatement.execute(PgStatement.java:123)
\tat com.shop.orders.OrderRepository.insert(OrderRepository.java:31)
\tat com.shop.orders.OrderService.create(OrderService.java:55)
\t... 4 more`;

const PYTHON = `Traceback (most recent call last):
  File "/app/shop/db.py", line 31, in insert
    cur.execute(sql, params)
  File "/usr/local/lib/python3.12/site-packages/psycopg/cursor.py", line 732, in execute
    raise ex.with_traceback(None)
psycopg.errors.UniqueViolation: duplicate key value violates unique constraint "orders_pkey"

The above exception was the direct cause of the following exception:

Traceback (most recent call last):
  File "/usr/local/lib/python3.12/site-packages/flask/app.py", line 880, in full_dispatch_request
    rv = self.dispatch_request()
         ^^^^^^^^^^^^^^^^^^^^^^^
  File "/app/shop/views.py", line 22, in create_order
    order = service.create(body)
  File "/app/shop/service.py", line 57, in create
    raise OrderError(f"Order {order.id} could not be saved") from e
shop.service.OrderError: Order 42 could not be saved`;

const GO = `goroutine 34 [running]:
runtime/debug.Stack()
\t/usr/local/go/src/runtime/debug/stack.go:26 +0x5e
main.(*Server).createOrder(0xc0000a4000, {0x7f1c, 0xc0001c2000}, 0xc0001b8000)
\t/app/server.go:57 +0x1d
net/http.HandlerFunc.ServeHTTP(0xc000012345?, {0x7f1c?, 0xc0001c2000?}, 0x0?)
\t/usr/local/go/src/net/http/server.go:2171 +0x29`;

const NODE = `TypeError: Cannot read properties of undefined (reading 'id')
    at OrderService.create (/app/dist/orders/service.js:57:21)
    at async /app/dist/orders/routes.js:22:5
    at Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)
    at node:internal/process/task_queues:95:5`;

const RUBY = `/app/app/services/order_service.rb:57:in 'OrderService#create'
/app/app/controllers/orders_controller.rb:22:in 'OrdersController#create'
/usr/local/bundle/gems/actionpack-7.1.3/lib/action_controller/metal/basic_implicit_render.rb:6:in 'send_action'`;

const PHP = `#0 /var/www/src/Service/OrderService.php(57): App\\Repository\\OrderRepository->insert(Object(App\\Entity\\Order))
#1 /var/www/src/Controller/OrderController.php(22): App\\Service\\OrderService->create(Array)
#2 /var/www/vendor/symfony/http-kernel/HttpKernel.php(181): App\\Controller\\OrderController->create(Object(Symfony\\Component\\HttpFoundation\\Request))
#3 {main}`;

const fns = (e: ReturnType<typeof toExceptions>[number]) => e.stacktrace?.frames.map((f) => f.function) ?? [];
const app = (e: ReturnType<typeof toExceptions>[number]) => e.stacktrace?.frames.filter((f) => f.in_app).map((f) => f.function) ?? [];

describe('stack traces from OpenTelemetry exceptions', () => {
  it('.NET: inner exception, async methods, library frames', () => {
    const [outer, inner] = toExceptions('System.InvalidOperationException', 'Order 42 could not be saved', DOTNET);
    expect(outer!.type).toBe('System.InvalidOperationException');
    expect(outer!.value).toBe('Order 42 could not be saved');
    // Oldest first; the frame that threw last.
    expect(fns(outer!)).toEqual(['AwaitRequestTask', 'Execute', 'lambda_method5', 'Create', 'CreateAsync']);
    expect(app(outer!)).toEqual(['Create', 'CreateAsync']);
    const last = outer!.stacktrace!.frames.at(-1)!;
    expect(last).toMatchObject({ module: 'Shop.Api.Services.OrderService', function: 'CreateAsync', filename: '/src/Shop.Api/Services/OrderService.cs', lineno: 57, in_app: true });
    expect(inner).toMatchObject({ type: 'Npgsql.PostgresException', value: '23505: duplicate key value violates unique constraint "orders_pkey"' });
    expect(fns(inner!)).toEqual(['InsertAsync', 'NextResult', 'ReadMessageLong']);
    expect(app(inner!)).toEqual(['InsertAsync']);
  });

  it('.NET: compiler-generated names', async () => {
    const { dotnetName } = await import('../src/otlp/stacktrace.ts');
    expect(dotnetName('Shop.OrderService.<CreateAsync>d__4.MoveNext')).toEqual({ module: 'Shop.OrderService', function: 'CreateAsync' });
    expect(dotnetName('Program.<>c.<<<Main>$>b__0_5>d.MoveNext')).toEqual({ module: 'Program', function: 'Main (lambda)' });
    expect(dotnetName('Program.<>c.<<Main>$>b__0_6')).toEqual({ module: 'Program', function: 'Main (lambda)' });
    expect(dotnetName('Shop.Api.Controllers.OrdersController.<>c__DisplayClass3_0.<Create>b__1')).toEqual({ module: 'Shop.Api.Controllers.OrdersController', function: 'Create (lambda)' });
    expect(dotnetName('Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddlewareImpl.<Invoke>g__Awaited|10_0')).toEqual({ module: 'Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddlewareImpl', function: 'Awaited' });
    expect(dotnetName('Shop.Cart.Add')).toEqual({ module: 'Shop.Cart', function: 'Add' });
  });

  it('Java: causes, module prefixes, "... n more"', () => {
    const [outer, cause] = toExceptions('java.lang.IllegalStateException', 'Order 42 could not be saved', JAVA);
    expect(app(outer!)).toEqual(['create', 'create']);
    expect(outer!.stacktrace!.frames.at(-1)).toMatchObject({ module: 'com.shop.orders.OrderService', function: 'create', filename: 'OrderService.java', lineno: 57 });
    expect(outer!.stacktrace!.frames[0]).toMatchObject({ module: 'java.lang.Thread', function: 'run', in_app: false });
    expect(cause).toMatchObject({ type: 'java.sql.SQLException', value: 'duplicate key' });
    expect(cause!.stacktrace!.frames.at(-1)).toMatchObject({ module: 'org.postgresql.jdbc.PgStatement', in_app: false });
  });

  it('Python: chained tracebacks, code lines, site-packages', () => {
    const [outer, cause] = toExceptions('shop.service.OrderError', 'Order 42 could not be saved', PYTHON);
    expect(fns(outer!)).toEqual(['full_dispatch_request', 'create_order', 'create']);
    expect(app(outer!)).toEqual(['create_order', 'create']);
    expect(outer!.stacktrace!.frames.at(-1)).toMatchObject({ filename: '/app/shop/service.py', lineno: 57, context_line: 'raise OrderError(f"Order {order.id} could not be saved") from e' });
    expect(outer!.stacktrace!.frames[0]!.context_line).toBe('rv = self.dispatch_request()'); // caret line skipped
    expect(cause).toMatchObject({ type: 'psycopg.errors.UniqueViolation', value: 'duplicate key value violates unique constraint "orders_pkey"' });
    expect(app(cause!)).toEqual(['insert']);
  });

  it('Go, JavaScript, Ruby, PHP', () => {
    const [go] = toExceptions('*errors.errorString', 'boom', GO);
    expect(fns(go!)).toEqual(['net/http.HandlerFunc.ServeHTTP', 'main.(*Server).createOrder', 'runtime/debug.Stack']);
    expect(app(go!)).toEqual(['main.(*Server).createOrder']);
    const [js] = toExceptions('TypeError', undefined, NODE);
    expect(js!.value).toBe("Cannot read properties of undefined (reading 'id')"); // from the text when the attribute is missing
    expect(app(js!)).toEqual([undefined, 'OrderService.create']);
    expect(js!.stacktrace!.frames.at(-1)).toMatchObject({ filename: '/app/dist/orders/service.js', lineno: 57, colno: 21 });
    const [rb] = toExceptions('OrderError', 'x', RUBY);
    expect(app(rb!)).toEqual(['OrdersController#create', 'OrderService#create']);
    const [php] = toExceptions('RuntimeException', 'x', PHP);
    expect(app(php!)).toEqual(['App\\Service\\OrderService->create', 'App\\Repository\\OrderRepository->insert']);
    expect(php!.stacktrace!.frames.at(-1)).toMatchObject({ filename: '/var/www/src/Service/OrderService.php', lineno: 57 });
  });

  it('takes the full type name from the text when the attribute has the short one (.NET logs)', () => {
    expect(toExceptions('InvalidOperationException', 'Order 42 could not be saved', DOTNET)[0]!.type).toBe('System.InvalidOperationException');
    expect(toExceptions('OrderError', 'x', 'shop.service.OtherError: x\n  File "/a.py", line 1, in f')[0]!.type).toBe('OrderError'); // not a suffix
  });

  it('without a usable stack trace: type and message only', () => {
    expect(toExceptions('Error', 'something broke', 'not a stack trace at all')).toEqual([{ type: 'Error', value: 'something broke' }]);
    expect(toExceptions(undefined, 'no type given', undefined)).toEqual([{ type: 'Error', value: 'no type given' }]);
    expect(toExceptions('X', 'y', `${'   at A.B() in /a.cs:line 1\n'.repeat(400)}`)[0]!.stacktrace!.frames).toHaveLength(250);
  });
});

const kv = (o: Record<string, string | boolean>) =>
  Object.entries(o).map(([key, v]) => ({ key, value: typeof v === 'boolean' ? { boolValue: v } : { stringValue: v } }));
const TRACE = '0af7651916cd43dd8448eb211c80319c';
const SPAN = 'b7ad6b7169203331';
const exceptionAttrs = { 'exception.type': 'System.InvalidOperationException', 'exception.message': 'Order 42 could not be saved', 'exception.stacktrace': DOTNET };
const resource = { attributes: kv({ 'service.name': 'shop-api', 'service.version': '1.4.0', 'deployment.environment.name': 'production' }) };

describe('OTLP exceptions become ERROR events', () => {
  it('from an "exception" span event, with the request of its entry span', () => {
    const t = translateTraces({
      resourceSpans: [{
        resource,
        scopeSpans: [{
          spans: [
            {
              traceId: TRACE, spanId: SPAN, name: 'POST /orders', kind: 2, startTimeUnixNano: '1764900000000000000', endTimeUnixNano: '1764900000250000000',
              attributes: kv({ 'http.request.method': 'POST', 'http.route': 'orders', 'url.full': 'https://shop.test/orders?token=abc' }).concat([{ key: 'http.response.status_code', value: { intValue: '500' } } as never]),
              status: { code: 2 },
              events: [
                { name: 'exception', timeUnixNano: '1764900000200000000', attributes: kv({ ...exceptionAttrs, 'exception.escaped': true }) },
                { name: 'cache.miss', timeUnixNano: '1764900000100000000', attributes: [] },
              ],
            },
          ],
        }],
      }],
    });
    expect(t.events.map((e) => e.event_type)).toEqual(['TRANSACTION', 'ERROR']);
    expect(t.weights).toEqual([1, 0]);
    const err = t.events[1]!;
    expect(err).toMatchObject({
      timestamp: new Date(1764900000200).toISOString(), severity: 'ERROR', service: 'shop-api', release: '1.4.0', environment: 'production', trace_id: TRACE, span_id: SPAN,
      data: { level: 'error', request: { method: 'POST', route: 'orders', url: 'https://shop.test/orders?token=abc', status_code: 500 } },
    });
    const data = err.data as { exceptions: { type: string; mechanism: unknown; stacktrace: { frames: unknown[] } }[] };
    expect(data.exceptions.map((e) => e.type)).toEqual(['System.InvalidOperationException', 'Npgsql.PostgresException']);
    expect(data.exceptions[0]!.mechanism).toEqual({ type: 'otel.span_event', handled: false });
  });

  it('builds the request URL from its parts when the span has no url.full (.NET, Java)', () => {
    const t = translateTraces({
      resourceSpans: [{ resource, scopeSpans: [{ spans: [{
        traceId: TRACE, spanId: SPAN, name: 'POST /orders/{id}', kind: 2, startTimeUnixNano: '1764900000000000000',
        attributes: kv({ 'http.request.method': 'POST', 'url.scheme': 'https', 'server.address': 'shop.test', 'url.path': '/orders/7', 'url.query': 'api_key=abc' }).concat([{ key: 'server.port', value: { intValue: '443' } } as never]),
        events: [{ name: 'exception', timeUnixNano: '1764900000200000000', attributes: kv(exceptionAttrs) }],
      }] }] }],
    });
    expect((t.events[0]!.data as { http: { url: string } }).http.url).toBe('https://shop.test/orders/7?api_key=abc');
    expect((t.events[1]!.data as { request: { url: string } }).request.url).toBe('https://shop.test/orders/7?api_key=abc'); // scrubbed later, like all URLs
  });

  it('from a log record with exception attributes; the same exception on the span gets the same id', () => {
    const log = (severityNumber: number, extra = {}) =>
      translateLogs({
        resourceLogs: [{
          resource,
          scopeLogs: [{
            scope: { name: 'Microsoft.AspNetCore.Diagnostics.ExceptionHandlerMiddleware' },
            logRecords: [{ timeUnixNano: '1764900000210000000', severityNumber, body: { stringValue: 'An unhandled exception has occurred while executing the request.' }, attributes: kv({ ...exceptionAttrs, ...extra }), traceId: TRACE, spanId: SPAN }],
          }],
        }],
      });
    const t = log(17);
    expect(t.events.map((e) => e.event_type)).toEqual(['LOG', 'ERROR']);
    expect(t.weights).toEqual([1, 0]);
    expect(t.events[1]).toMatchObject({ severity: 'ERROR', trace_id: TRACE, span_id: SPAN, data: { level: 'error' } });
    expect((t.events[1]!.data as { exceptions: unknown[] }).exceptions[0]).toMatchObject({ type: 'System.InvalidOperationException', mechanism: { type: 'otel.log' } });
    const fromSpan = translateTraces({
      resourceSpans: [{ resource, scopeSpans: [{ spans: [{ traceId: TRACE, spanId: SPAN, name: 'x', kind: 2, startTimeUnixNano: '1764900000000000000', events: [{ name: 'exception', timeUnixNano: '1764900000200000000', attributes: kv(exceptionAttrs) }] }] }] }],
    });
    expect(fromSpan.events[1]!.event_id).toBe(t.events[1]!.event_id);
    // .NET: the log exporter sends the short type name, the span the full one; still one occurrence.
    const short = translateLogs({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{ timeUnixNano: '1764900000230000000', severityNumber: 17, body: { stringValue: 'x' }, attributes: kv({ ...exceptionAttrs, 'exception.type': 'InvalidOperationException' }), traceId: TRACE, spanId: SPAN }] }] }] });
    expect(short.events[1]!.event_id).toBe(fromSpan.events[1]!.event_id);
    expect(log(21).events[1]).toMatchObject({ severity: 'FATAL', data: { level: 'fatal' } });
    expect(log(13).events[1]).toMatchObject({ severity: 'WARN', data: { level: 'warning' } });
    expect(log(9).events.map((e) => e.event_type)).toEqual(['LOG']); // INFO with an exception: a log only
  });

  it('log exceptions without a trace context get distinct, retry-stable ids', () => {
    const at = (ns: string) =>
      translateLogs({ resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{ timeUnixNano: ns, severityNumber: 17, body: { stringValue: 'failed' }, attributes: kv(exceptionAttrs) }] }] }] }).events[1]!;
    expect(at('1764900000210000000').event_id).toBe(at('1764900000210000000').event_id);
    expect(at('1764900000210000000').event_id).not.toBe(at('1764900000220000000').event_id);
    expect(at('1764900000210000000')).not.toHaveProperty('trace_id');
  });
});
