using System.Windows.Input;

namespace LocalGateway.Gui.ViewModels;

public sealed class SubscriptionCardViewModel
{
    public SubscriptionCardViewModel(
        string name,
        string usedText,
        string totalText,
        string hint,
        string errorText,
        ICommand refreshCommand)
    {
        Name = name;
        UsedText = usedText;
        TotalText = totalText;
        Hint = hint;
        ErrorText = errorText;
        RefreshCommand = refreshCommand;
    }

    public string Name { get; }

    public string UsedText { get; }

    public string TotalText { get; }

    public string Hint { get; }

    public bool HasHint => Hint.Length > 0;

    public string ErrorText { get; }

    public bool HasError => ErrorText.Length > 0;

    public ICommand RefreshCommand { get; }
}
