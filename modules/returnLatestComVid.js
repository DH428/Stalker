module.exports = (html) => {
    let stuff;
    try{
        let jstr = html.match(/(?<=var ytInitialData = )(.*)(?=;<\/script>)/g)[0].replace(/(\r\n|\n|\r)/g, "");
        let cjstr = jstr.split(";</script>")[0];
        stuff = JSON.parse(cjstr);
    }catch(e){
        return {
            "error": e,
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
            "error": e,
            "data": false
        };
    }

    function getVideoID(obj, video_id="") {
        for (let key in obj) {
            if(typeof obj[key] === 'string' && key == "videoId"){
                video_id = obj[key];
            }
            if(typeof obj[key] === 'string' && key == "style" && obj[key] == "BADGE_STYLE_TYPE_MEMBERS_ONLY"){
                return video_id;
            }
            if (typeof obj[key] === 'object' && obj[key] !== null) {       
                let c = getVideoID(obj[key], video_id);
                if(c){
                    return c;
                }
            }
        }
    }
    
    let imp_url = getVideoID(stuff)

    return {
        "error": false,
        "data": imp_url,
        "channel_id": channel_id,
        "channel_name": channel_name
    };
}