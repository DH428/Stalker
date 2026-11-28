module.exports = (html, with_members_content=false) => {
    const upcomming_localization = [
        "Scheduled for",
        "Geplant für"
    ];

    const views_localization = [
        "views",
        "Aufrufe"
    ]

    let stuff;

    try{
        let jstr = html.match(/(?<=var ytInitialData = )(.*)(?=;<\/script>)/g)[0].replace(/(\r\n|\n|\r)/g, "");
        let cjstr = jstr.split(";</script>")[0];
        stuff = JSON.parse(cjstr);
    }catch(e){
        return {
            "error": "stuff: " + e,
            "data": false
        };
    }

    let channel_id
    let channel_name;
    try{
        channel_id = stuff.microformat.microformatDataRenderer.urlCanonical.split("/").pop()
        channel_name = stuff.microformat.microformatDataRenderer.title;
    }catch(e){
        return {
            "error": "channel: " + e,
            "data": false
        };
    }

    let latest_video_id = "";
    let is_members_content = false;
    let is_members_content_url = "";
    let next_scheduled_video_id = "";
    let is_live = false;
    let is_vod = false;
    let video_type = "";

    function recJSONCrawler(obj){
        for (let key in obj){
            if (typeof obj[key] === 'object' && obj[key] !== null){
                recJSONCrawler(obj[key]);

                if(is_live || is_vod){
                    return latest_video_id;
                }
            }

            if(typeof obj[key] === 'string'){
                if(obj[key] && obj[key].startsWith("https://i.ytimg.com/vi/")){
                    let match = obj[key].match(/(?<=\/vi\/)[^/]+(?=\/)/);
                    if(match[0] && match[0] != latest_video_id){
                        if(latest_video_id && deciderLogic()){
                            return;
                        }
                        latest_video_id = match[0]
                    }
                }

                if(obj[key] && (key == "videoId" || key == "animationActivationTargetId") && obj[key] != latest_video_id){
                    if(latest_video_id && deciderLogic()){
                        return;
                    }
                    latest_video_id = obj[key];
                }

                if(obj[key] == "BADGE_MEMBERS_ONLY" || obj[key] == "BADGE_STYLE_TYPE_MEMBERS_ONLY"){
                    is_members_content = true
                    is_members_content_url = latest_video_id || ""
                }

                if(obj[key] == "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE" || (key == "label" && obj[key] == "LIVE")){
                    video_type = "live";
                }

                // scheduled stream based on upcomming_localization
                if(upcomming_localization.some(prefix => obj[key].startsWith(prefix))){
                    video_type = "scheduled";
                }

                // vod based on view count
                if(views_localization.some(suffix => obj[key].endsWith(suffix))){
                    video_type = "vod";
                }
            }
        }
    }

    function deciderLogic(){
        if(!(is_members_content && !with_members_content)){
            switch(video_type){
                case "live":
                    is_live = true;
                    return latest_video_id;
                case "scheduled":
                    next_scheduled_video_id = latest_video_id
                    break;
                case "vod":
                    is_vod = true;
                    if(next_scheduled_video_id){
                        latest_video_id = next_scheduled_video_id
                    }
                    return latest_video_id;
            }
        }

        latest_video_id = "";
        is_members_content = false;
        video_type = ""
    }

    recJSONCrawler(stuff);

    if(!is_live){
        latest_video_id = next_scheduled_video_id || latest_video_id
    }

    return {
        "error": false,
        "data": latest_video_id,
        "channel_id": channel_id,
        "channel_name": channel_name
    };
}