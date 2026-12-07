using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text.RegularExpressions;

if (args.Length != 2 || !Regex.IsMatch(args[1], @"\Avscode-local-acp-[a-f0-9]{32}\z") ||
    args[0] is not ("listen" or "connect" or "check-acl"))
{
    Console.Error.WriteLine("Usage: WindowsPipe (listen|connect|check-acl) vscode-local-acp-<32 lowercase hex digits>");
    return 2;
}

const PipeOptions options = PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly;
try
{
    if (args[0] == "connect")
    {
        await using var client = new NamedPipeClientStream(
            ".", args[1], PipeDirection.InOut, options, TokenImpersonationLevel.Identification);
        await client.ConnectAsync(5000);
        await Relay(client);
    }
    else
    {
        await using var server = new NamedPipeServerStream(
            args[1], PipeDirection.InOut, NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte, options);
        VerifyAccess(server);
        if (args[0] == "check-acl")
        {
            Console.Error.WriteLine("Named pipe owner and allow rules match the current Windows user.");
        }
        else
        {
            await server.WaitForConnectionAsync();
            await Console.Error.WriteLineAsync("LOCAL_ACP_CONNECTED");
            await Relay(server);
        }
    }
    return 0;
}
catch (TimeoutException)
{
    Console.Error.WriteLine("VS Code Local ACP is unavailable. Open the configured workspace and run Local ACP: Start Bridge.");
    return 1;
}
catch (Exception error) when (error is IOException or UnauthorizedAccessException)
{
    Console.Error.WriteLine($"IPC failed ({error.GetType().Name}).");
    return 1;
}

static void VerifyAccess(NamedPipeServerStream server)
{
    using var identity = WindowsIdentity.GetCurrent();
    var user = identity.User;
    var security = server.GetAccessControl();
    var rules = security.GetAccessRules(true, true, typeof(SecurityIdentifier));
    if (user is null || !user.Equals(security.GetOwner(typeof(SecurityIdentifier))) ||
        !rules.OfType<PipeAccessRule>().Any(rule =>
            rule.AccessControlType == AccessControlType.Allow && user.Equals(rule.IdentityReference)) ||
        rules.OfType<PipeAccessRule>().Any(rule =>
            rule.AccessControlType == AccessControlType.Allow && !user.Equals(rule.IdentityReference)))
    {
        throw new UnauthorizedAccessException("Expected only the current user to have named pipe access.");
    }
}

static async Task Relay(PipeStream pipe)
{
    using var input = Console.OpenStandardInput();
    using var output = Console.OpenStandardOutput();
    var upload = input.CopyToAsync(pipe);
    var download = pipe.CopyToAsync(output);
    // The connection lifetime owns both directions. Finishing either side closes the pipe.
    await await Task.WhenAny(upload, download);
}
